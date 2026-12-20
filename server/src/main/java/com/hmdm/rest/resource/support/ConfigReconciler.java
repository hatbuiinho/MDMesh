package com.hmdm.rest.resource.support;

import com.hmdm.persistence.AgentCommandDAO;
import com.hmdm.persistence.AppUsageDAO;
import com.hmdm.persistence.UnsecureDAO;
import com.hmdm.persistence.domain.AgentCommand;
import com.hmdm.persistence.domain.Application;
import com.hmdm.persistence.domain.Configuration;
import com.hmdm.persistence.domain.Device;
import com.hmdm.rest.json.agent.DesiredConfig;
import com.hmdm.util.AgentCapabilityTokens;
import com.hmdm.util.ConfigReconcileDecision;
import com.hmdm.util.DesiredConfigBuilder;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import javax.inject.Inject;
import javax.inject.Singleton;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Desired-state reconciliation for the command-driven agent. Called from every check-in: if the device's
 * reported applied revision differs from its configuration's current revision, queue ONE {@code config.apply}.
 * The document is rebuilt from the Configuration row each time (no stored revision to drift), using the
 * optimized app query (two plain selects per capable check-in — no temp table).
 */
@Singleton
public class ConfigReconciler {
    private static final Logger logger = LoggerFactory.getLogger(ConfigReconciler.class);

    private final UnsecureDAO unsecureDAO;
    private final AgentCommandDAO commandDAO;
    private final AppUsageDAO appUsageDAO;
    @Inject private com.hmdm.persistence.NetworkAccessDAO networkAccessDAO;
    @Inject private com.hmdm.persistence.AppInstallDAO appInstallDAO;

    @Inject
    public ConfigReconciler(UnsecureDAO unsecureDAO, AgentCommandDAO commandDAO, AppUsageDAO appUsageDAO) {
        this.unsecureDAO = unsecureDAO;
        this.commandDAO = commandDAO;
        this.appUsageDAO = appUsageDAO;
    }

    /** The desired-state document for the device's configuration, or null when it has none. */
    public DesiredConfig currentDocument(Device device) {
        if (device == null || device.getConfigurationId() == null) return null;
        Configuration cfg = unsecureDAO.getConfigurationById(device.getConfigurationId());
        if (cfg == null) return null;
        List<Application> apps = unsecureDAO.getPlainConfigurationAppsOptimized(cfg.getId());
        DesiredConfig doc = DesiredConfigBuilder.build(cfg, apps);
        doc.setAppUsage(appUsageDAO.desiredForDevice(cfg.getId(), device.getNumber()));
        if (networkAccessDAO != null) doc.setWebAccess(networkAccessDAO.decorate(cfg.getId(),device.getNumber(),doc.getWebAccess()));
        if (appInstallDAO != null) appInstallDAO.invalidate(device.getNumber(), cfg.getId());
        if (appInstallDAO != null && doc.getApplications() != null && doc.getApplications().isEnforceAllowlist()) {
            java.util.Set<String> allowed = new java.util.TreeSet<>(doc.getApplications().getAllowedPackages());
            allowed.addAll(appInstallDAO.grants(device.getNumber(), cfg.getId()));
            doc.getApplications().setAllowedPackages(new java.util.ArrayList<>(allowed));
        }
        doc.setRevision(DesiredConfigBuilder.revision(doc));
        return doc;
    }

    public String currentRevision(Device device) {
        DesiredConfig d = currentDocument(device);
        return d == null ? null : d.getRevision();
    }

    /** @return true when a config.apply was enqueued. Never throws. */
    public boolean reconcile(Device device, Set<String> deviceTokens, String appliedRevision, long now) {
        try {
            // Cost short-circuit only: an old agent without the capability pays nothing (no config/app
            // query at all). ConfigReconcileDecision.decide still re-checks this same gate below.
            if (!AgentCapabilityTokens.isAllowed(DesiredConfigBuilder.CAPABILITY, deviceTokens)) return false;
            DesiredConfig doc = currentDocument(device);
            if (doc == null) return false;
            String requiredCapability = DesiredConfigBuilder.requiredCapability(doc);
            // Never let an old config.apply-capable agent acknowledge a revision containing any
            // policy it silently ignores. Require every feature used by this document.
            if (!AgentCapabilityTokens.isAllowed(requiredCapability, deviceTokens)) {
                if (doc.getApplications() != null && doc.getApplications().getBlockedPackages() != null) {
                    commandDAO.cancelSupersededConfigApply(device.getNumber(), DesiredConfigBuilder.toPayloadJson(doc), now);
                }
                return false;
            }
            // Steady state (device already applied this revision) must cost only the config + apps
            // selects: skip the command-queue lookups entirely. decide() would return NOOP anyway.
            if (doc.getRevision().equals(appliedRevision)) return false;
            String number = device.getNumber();
            String payload = DesiredConfigBuilder.toPayloadJson(doc);
            // An older open command must never block a newer desired revision. This also releases
            // pending commands whose old capability gate is no longer satisfiable by the agent.
            commandDAO.cancelSupersededConfigApply(number, payload, now);
            boolean open = commandDAO.hasOpenOfType(number, DesiredConfigBuilder.COMMAND_TYPE);
            AgentCommand latest = open ? null : commandDAO.findLatestOfType(number, DesiredConfigBuilder.COMMAND_TYPE);
            if (ConfigReconcileDecision.decide(deviceTokens, doc.getRevision(), appliedRevision, open, latest, now)
                    != ConfigReconcileDecision.Action.ENQUEUE) {
                return false;
            }
            AgentCommand cmd = new AgentCommand();
            cmd.setDeviceNumber(number);
            cmd.setType(DesiredConfigBuilder.COMMAND_TYPE);
            cmd.setPayload(payload);
            cmd.setRequiresCapability(requiredCapability);
            cmd.setStatus("pending");
            cmd.setCreatedAt(now);
            if (!commandDAO.insertConfigApplyIfAbsent(cmd)) return false;
            logger.info("config.apply queued for {} (revision {} -> {})", number, appliedRevision, doc.getRevision());
            return true;
        } catch (Exception e) {
            // A broken configuration fails on EVERY check-in of every device on it: WARN at most once
            // per minute per configuration id, DEBUG otherwise.
            Integer cfgId = device == null ? null : device.getConfigurationId();
            String number = device == null ? "?" : device.getNumber();
            if (shouldWarn(cfgId == null ? Integer.valueOf(-1) : cfgId, System.currentTimeMillis())) {
                logger.warn("config reconcile skipped for {} (configuration {})", number, cfgId, e);
            } else {
                logger.debug("config reconcile skipped for {} (configuration {})", number, cfgId, e);
            }
            return false;
        }
    }

    static final long WARN_INTERVAL_MS = 60_000L;
    private final ConcurrentHashMap<Integer, Long> lastWarnAt = new ConcurrentHashMap<Integer, Long>();

    /** True when no WARN was logged for this configuration in the last {@link #WARN_INTERVAL_MS}. */
    boolean shouldWarn(Integer configurationId, long now) {
        Long prev = lastWarnAt.get(configurationId);
        if (prev != null && now - prev < WARN_INTERVAL_MS) return false;
        if (prev == null) return lastWarnAt.putIfAbsent(configurationId, now) == null;
        return lastWarnAt.replace(configurationId, prev, now);
    }
}
