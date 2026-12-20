package com.hmdm.rest.filter;

import org.junit.Test;
import static org.junit.Assert.*;

public class ScopedManagementRoutesTest {
    @Test public void scopedManagementRoutesAllowOnlyReviewedOperations() {
        assertTrue(ScopedManagementRoutes.allows("POST", "/rest/private/devices/search"));
        assertTrue(ScopedManagementRoutes.allows("PUT", "/rest/private/configurations"));
        assertTrue(ScopedManagementRoutes.allows("POST", "/rest/private/agent/v1/devices/device-1/commands"));
        assertTrue(ScopedManagementRoutes.allows("POST", "/rest/private/agent/v1/token"));
        assertTrue(ScopedManagementRoutes.allows("GET", "/rest/private/network-access/device/device-1/activity"));
        assertTrue(ScopedManagementRoutes.allows("POST", "/rest/private/network-access/device/device-1/activity"));
        assertFalse(ScopedManagementRoutes.allows("GET", "/rest/private/users/all"));
        assertFalse(ScopedManagementRoutes.allows("PUT", "/rest/private/users"));
        assertFalse(ScopedManagementRoutes.allows("PUT", "/rest/private/configurations/copy"));
        assertFalse(ScopedManagementRoutes.allows("DELETE", "/rest/private/configurations/1"));
        assertFalse(ScopedManagementRoutes.allows("POST", "/rest/private/agent/v1/rollout"));
        assertFalse(ScopedManagementRoutes.allows("POST", "/rest/private/agent/v1/releases"));
        assertFalse(ScopedManagementRoutes.allows("PUT", "/rest/private/applications/android"));
        assertTrue(ScopedManagementRoutes.allows("GET", "/rest/private/play/search"));
        assertTrue(ScopedManagementRoutes.allows("POST", "/rest/private/applications/selection"));
        assertFalse(ScopedManagementRoutes.allows("POST", "/rest/private/play/import"));
        assertFalse(ScopedManagementRoutes.allows("POST", "/rest/private/play/pair"));
        assertFalse(ScopedManagementRoutes.allows("GET", "/rest/private/agent/v1/devices/%2e%2e/state"));
        assertFalse(ScopedManagementRoutes.allows("GET", "/rest/private/agent/v1/devices/x%2Fstate/state"));
    }
}
