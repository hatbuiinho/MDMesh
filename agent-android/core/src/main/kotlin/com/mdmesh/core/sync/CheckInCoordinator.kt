package com.mdmesh.core.sync

import com.mdmesh.core.capability.CapabilitySource
import com.mdmesh.core.command.CommandDispatcher
import com.mdmesh.core.net.MdmApi
import com.mdmesh.core.state.DeviceStateSource
import com.mdmesh.core.store.DeviceIdentity
import com.mdmesh.core.store.ConfigStateStore
import com.mdmesh.core.store.InMemoryConfigStateStore
import com.mdmesh.core.telemetry.EventSink
import com.mdmesh.core.telemetry.TelemetrySource
import com.mdmesh.policy.ApplicationAllowlist
import com.mdmesh.policy.ApplicationAllowlistResult
import com.mdmesh.proto.AgentCheckInRequest
import com.mdmesh.proto.EventType
import com.mdmesh.core.usage.AppUsageManager
import com.mdmesh.core.usage.UnsupportedAppUsageManager
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import javax.inject.Inject
import javax.inject.Singleton

/**
 * One full check-in cycle — the source of truth of the sync loop:
 *
 *  1. ensure the device is enrolled (server-issued id);
 *  2. drain pending command acks and POST them together with the fresh capabilities;
 *  3. dispatch each returned (capability-gated) command;
 *  4. buffer the new results for delivery on the next cycle.
 *
 * [runOnce] is single-flight process-wide (singleton + mutex): the periodic worker, the one-shot
 * worker, the foreground service, the doze heartbeat and WebSocket wakes all race into it, and a
 * fresh device firing several concurrent enrolls burns its single-use token.
 *
 * Network/enroll failures bubble up so [CheckInWorker] applies WorkManager backoff; any
 * drained acks are restored to the buffer so they retry. Per-command failures never abort
 * the batch — they become `failed`/`unsupported`/`expired` results.
 */
@Singleton
class CheckInCoordinator @Inject constructor(
    private val api: MdmApi,
    private val enrollment: EnrollmentManager,
    private val identity: DeviceIdentity,
    private val capabilitySource: CapabilitySource,
    private val dispatcher: CommandDispatcher,
    private val pending: PendingResults,
    private val stateSource: DeviceStateSource,
    private val telemetrySource: TelemetrySource,
    private val eventSink: EventSink,
    private val hardwareIdSource: HardwareIdSource = HardwareIdSource { null },
    private val syncStatus: SyncStatus = SyncStatus(),
    private val appUsage: AppUsageManager = UnsupportedAppUsageManager,
    private val configStateStore: ConfigStateStore = InMemoryConfigStateStore(),
    private val applicationAllowlist: ApplicationAllowlist = ApplicationAllowlist { _, _ ->
        ApplicationAllowlistResult(false)
    },
) {

    private val mutex = Mutex()

    fun canReenroll(): Boolean =
        syncStatus.lastError.value?.message == "error.agent.unauthorized"

    suspend fun reenroll(previousId: String, token: String): Unit = mutex.withLock {
        check(identity.current() == previousId && canReenroll()) {
            "Trạng thái đăng ký đã thay đổi. Hãy kiểm tra lại kết nối."
        }
        enrollment.reenroll(token)
        // Results buffered under the previous registration belong to that device.
        pending.drain()
        runCheckIn()
    }

    suspend fun runOnce(): Unit = mutex.withLock {
        runCheckIn()
    }

    private suspend fun runCheckIn() {
        try {
            // Package broadcasts are not reliable on every OEM/Play Store combination. Reconcile
            // the locally persisted allowlist on every check-in as a desired-state safety net, so
            // an app missed by PACKAGE_ADDED cannot remain usable indefinitely merely because the
            // server-side configuration revision has not changed.
            runCatching {
                configStateStore.load()?.applications?.let { applications ->
                    applicationAllowlist.apply(
                        applications.enforceAllowlist,
                        applications.allowedPackages.toSet(),
                        applications.blockedPackages?.toSet(),
                    )
                }
            }
            // Commands are delivered in one response, while their ACKs and any resulting state
            // (notably appliedConfigRevision) travel in the next request. Flush that follow-up
            // immediately so the server/UI sees convergence now instead of at the next 15-minute
            // WorkManager tick. Keep it bounded to one extra request: newly returned commands are
            // buffered for the next wake rather than creating an unbounded sync loop.
            if (cycle()) cycle()
            syncStatus.clear()
        } catch (t: Throwable) {
            if (t !is CancellationException) syncStatus.recordFailure(t)
            throw t
        }
    }

    /** @return true when this response delivered commands whose results need a prompt flush. */
    private suspend fun cycle(): Boolean {
        val deviceId = enrollment.ensureEnrolled()
        val authorization = "Bearer ${identity.secret().orEmpty()}"
        val matrix = capabilitySource.matrix(deviceId)
        val acks = pending.drain()
        val bufferedEvents = eventSink.drain()

        val response = try {
            api.checkIn(
                authorization,
                AgentCheckInRequest(
                    deviceId = deviceId,
                    capabilities = matrix.capabilities,
                    results = acks,
                    state = runCatching { stateSource.snapshot() }.getOrNull(),
                    telemetry = runCatching { telemetrySource.snapshot() }.getOrNull(),
                    events = bufferedEvents,
                    hardwareId = runCatching { hardwareIdSource.get() }.getOrNull(),
                    appUsage = runCatching { appUsage.evaluateAndReport() }.getOrDefault(emptyList()),
                ),
            )
        } catch (t: Throwable) {
            pending.restore(acks) // not yet acknowledged by the server; retry next cycle
            eventSink.restore(bufferedEvents)
            throw t
        }

        val data = response.data
        if (!response.isOk || data == null) {
            pending.restore(acks)
            eventSink.restore(bufferedEvents)
            throw CheckInException(response.message ?: "check-in rejected")
        }

        val results = data.commands.map { dispatcher.dispatch(it) }
        pending.add(results)
        // Record each command outcome as a timeline event (flushed next cycle).
        results.forEach { eventSink.record(EventType.COMMAND_RESULT, "${it.commandId}:${it.status}") }
        return results.isNotEmpty()
    }
}

/** A check-in was rejected by the server. Lets the worker retry with backoff. */
class CheckInException(message: String) : Exception(message)
