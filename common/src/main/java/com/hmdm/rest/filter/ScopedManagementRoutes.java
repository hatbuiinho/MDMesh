package com.hmdm.rest.filter;

/** Private API operations that enforce configuration or device ownership for scoped users. */
final class ScopedManagementRoutes {
    private ScopedManagementRoutes() {}

    static boolean allows(String method, String path) {
        if (!path.startsWith("/rest/private/")) return false;
        String route = path.substring("/rest/private/".length());
        // Reject paths whose normalization could change which resource is invoked.
        String lower = route.toLowerCase(java.util.Locale.ROOT);
        if (route.contains(";") || route.contains("..") || route.contains("//") || route.contains("\\") ||
                lower.contains("%2f") || lower.contains("%5c") || lower.contains("%2e") || lower.contains("%25") ||
                lower.contains("%3b")) return false;
        switch (method) {
            case "GET":
                return route.matches("users/current|summary/devices|configurations/(search(/[^/]+)?|list|applications(/[0-9]+)?|[0-9]+)")
                        || route.matches("devices/(number/[^/]+|[0-9]+/applicationSettings)")
                        || route.matches("agent/v1/(releases|configurations/syncSummary|devices/[^/]+/(state|capabilities|configStatus|telemetry|events|commands(/[0-9]+)?|apps/latest|locations))")
                        || route.matches("applications/(search(/[^/]+)?|[0-9]+/versions)|play/(status|search)")
                        || route.matches("app-usage/(configuration/[0-9]+|report|summary|device/[^/]+/report)")
                        || route.matches("network-access/(configuration/[0-9]+|device/[^/]+/activity|requests(/[0-9]+/history)?)")
                        || route.matches("app-requests(/[0-9]+/history)?");
            case "PUT":
                return route.matches("users/current|configurations|configurations/application/upgrade|devices|app-usage/configuration/[0-9]+|network-access/configuration/[0-9]+");
            case "POST":
                return route.matches("devices/(search|autocomplete|deleteBulk|[0-9]+/(description|applicationSettings(/notify)?))")
                        || route.matches("agent/v1/(token|bulk/commands|devices/[^/]+/(commands|sync|syncApps))")
                        || route.matches("applications/selection|app-usage/device/[^/]+/override|network-access/(notifications/register|device/[^/]+/activity|requests/[0-9]+/decision)|app-requests/[0-9]+/decision");
            case "DELETE":
                return route.matches("devices/[0-9]+");
            default:
                return false;
        }
    }
}
