package com.mdmesh.policy

import org.junit.Assert.assertEquals
import org.junit.Test

class ApplicationAllowlistPlannerTest {
    @Test fun blocklistRestoresPreviouslyHiddenAppsAndBlocksOnlySelectedInstalledApps() {
        val plan = ApplicationAllowlistPlanner.plan(
            enabled = false,
            launchablePackages = setOf("selected", "other", "agent"),
            allowedPackages = emptySet(),
            protectedPackages = setOf("agent"),
            managedHiddenPackages = setOf("old", "stillSelected"),
            blockedPackages = setOf("selected", "stillSelected", "agent", "notInstalled"),
        )
        assertEquals(setOf("selected"), plan.hide)
        assertEquals(setOf("old"), plan.restore)
        assertEquals(setOf("stillSelected"), plan.retainManaged)
    }

    @Test fun blocklistChecksNewlyInstalledPackagesWithoutBlockingOtherApps() {
        assertEquals(true, ApplicationAllowlistPlanner.shouldHideNewPackage(false, "selected", emptySet(), emptySet(), setOf("selected")))
        assertEquals(false, ApplicationAllowlistPlanner.shouldHideNewPackage(false, "other", emptySet(), emptySet(), setOf("selected")))
        assertEquals(false, ApplicationAllowlistPlanner.shouldHideNewPackage(false, "selected", emptySet(), setOf("selected"), setOf("selected")))
    }

    @Test fun newlyInstalledPackageIsDeniedWithoutWaitingForLauncherDiscovery() {
        assertEquals(true, ApplicationAllowlistPlanner.shouldHideNewPackage(
            true, "com.example.new", setOf("com.example.allowed"), setOf("com.mdmesh.agent"),
        ))
        assertEquals(false, ApplicationAllowlistPlanner.shouldHideNewPackage(
            true, "com.example.allowed", setOf("com.example.allowed"), emptySet(),
        ))
        assertEquals(false, ApplicationAllowlistPlanner.shouldHideNewPackage(
            true, "com.mdmesh.agent", emptySet(), setOf("com.mdmesh.agent"),
        ))
        assertEquals(false, ApplicationAllowlistPlanner.shouldHideNewPackage(
            false, "com.example.new", emptySet(), emptySet(),
        ))
    }

    @Test fun newlyInstalledLaunchablePackageIsHiddenUnlessAllowedOrProtected() {
        assertEquals(true, ApplicationAllowlistPlanner.shouldHidePackage(
            true, "com.example.new", true, setOf("com.example.allowed"), setOf("com.mdmesh.agent"),
        ))
        assertEquals(false, ApplicationAllowlistPlanner.shouldHidePackage(
            true, "com.example.allowed", true, setOf("com.example.allowed"), emptySet(),
        ))
        assertEquals(false, ApplicationAllowlistPlanner.shouldHidePackage(
            true, "com.mdmesh.agent", true, emptySet(), setOf("com.mdmesh.agent"),
        ))
        assertEquals(false, ApplicationAllowlistPlanner.shouldHidePackage(
            false, "com.example.new", true, emptySet(), emptySet(),
        ))
    }

    @Test fun hidesOnlyLaunchableDisallowedPackages() {
        val plan = ApplicationAllowlistPlanner.plan(
            enabled = true,
            launchablePackages = setOf("allowed", "blocked", "agent", "home"),
            allowedPackages = setOf("allowed"),
            protectedPackages = setOf("agent", "home"),
            managedHiddenPackages = emptySet(),
        )
        assertEquals(setOf("blocked"), plan.hide)
        assertEquals(emptySet<String>(), plan.restore)
    }

    @Test fun changingTheAllowlistRestoresOnlyPackagesManagedByMdmesh() {
        val plan = ApplicationAllowlistPlanner.plan(
            enabled = true,
            launchablePackages = setOf("newlyAllowed", "stillBlocked", "externallyHidden"),
            allowedPackages = setOf("newlyAllowed"),
            protectedPackages = emptySet(),
            managedHiddenPackages = setOf("newlyAllowed", "stillBlocked"),
        )
        assertEquals(setOf("externallyHidden"), plan.hide)
        assertEquals(setOf("newlyAllowed"), plan.restore)
        assertEquals(setOf("stillBlocked"), plan.retainManaged)
    }

    @Test fun reconciliationDoesNotRestoreAHiddenDisallowedPackageMissingFromLauncherQuery() {
        val plan = ApplicationAllowlistPlanner.plan(
            enabled = true,
            launchablePackages = emptySet(),
            allowedPackages = emptySet(),
            protectedPackages = emptySet(),
            managedHiddenPackages = setOf("hiddenByMdmesh"),
        )
        assertEquals(emptySet<String>(), plan.hide)
        assertEquals(emptySet<String>(), plan.restore)
        assertEquals(setOf("hiddenByMdmesh"), plan.retainManaged)
    }

    @Test fun disablingRestoresEveryPackageManagedByMdmesh() {
        val plan = ApplicationAllowlistPlanner.plan(
            enabled = false,
            launchablePackages = setOf("a", "b"),
            allowedPackages = emptySet(),
            protectedPackages = emptySet(),
            managedHiddenPackages = setOf("a", "old"),
        )
        assertEquals(emptySet<String>(), plan.hide)
        assertEquals(setOf("a", "old"), plan.restore)
    }
}
