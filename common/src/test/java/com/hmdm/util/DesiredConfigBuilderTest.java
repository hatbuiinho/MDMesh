package com.hmdm.util;

import com.hmdm.persistence.domain.Application;
import com.hmdm.persistence.domain.Configuration;
import com.hmdm.persistence.domain.IconSize;
import com.hmdm.persistence.domain.RequestUpdatesType;
import com.hmdm.rest.json.agent.DesiredConfig;
import com.hmdm.rest.json.agent.DesiredAppUsage;
import com.hmdm.rest.json.agent.DesiredWebAccess;
import org.junit.Test;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.Scanner;
import static org.junit.Assert.*;

public class DesiredConfigBuilderTest {

    @Test
    public void web_filter_scope_selects_and_sorts_valid_packages() {
        Configuration c = new Configuration();
        c.setId(42);
        c.setWebAccessMode("BLOCKLIST");
        c.setWebAccessDomains("example.com");
        c.setWebAccessScope("SELECTED");
        c.setWebAccessPackages("com.z.browser, com.a.browser\ninvalid com.a.browser");
        DesiredWebAccess policy = DesiredConfigBuilder.build(c, Collections.emptyList()).getWebAccess();
        assertEquals("SELECTED", policy.getScope());
        assertEquals(Arrays.asList("com.a.browser", "com.z.browser"), policy.getPackages());
    }

    /** Application ids and version ids are deliberately distinct: mainAppId is an applicationVersions.id. */
    private static Application app(int id, int versionId, String pkg, int action) {
        Application a = new Application(); a.setId(id); a.setUsedVersionId(versionId); a.setPkg(pkg); a.setAction(action); return a;
    }

    private static Configuration kioskConfig() {
        Configuration c = new Configuration();
        c.setId(12); c.setWifi(true); c.setBluetooth(false); c.setUsbStorage(null); c.setDisableScreenshots(true);
        c.setKioskMode(true); c.setMainAppId(505); c.setKioskExit(true); c.setKioskHome(true); c.setKioskRecents(false);
        c.setPassword("s3cret"); c.setBackgroundColor("#000000"); c.setTextColor("#ffffff"); c.setIconSize(IconSize.LARGE);
        c.setRequestUpdates(RequestUpdatesType.GPS);
        return c;
    }

    private static String resource(String name) {
        InputStream in = DesiredConfigBuilderTest.class.getResourceAsStream("/contract/v1/" + name);
        return new Scanner(in, StandardCharsets.UTF_8.name()).useDelimiter("\\A").next().trim();
    }

    @Test
    public void tri_state_policies_only_include_managed_keys_and_screenshots_is_inverted() {
        DesiredConfig d = DesiredConfigBuilder.build(kioskConfig(), Collections.emptyList());
        assertEquals(Boolean.TRUE, d.getPolicies().get("wifi"));
        assertEquals(Boolean.FALSE, d.getPolicies().get("bluetooth"));
        assertFalse("null usbStorage = not managed", d.getPolicies().containsKey("usbStorage"));
        assertEquals("disableScreenshots=true -> screenshots=false", Boolean.FALSE, d.getPolicies().get("screenshots"));
    }

    @Test
    public void kiosk_single_when_main_app_is_the_only_install_app() {
        DesiredConfig d = DesiredConfigBuilder.build(kioskConfig(), Arrays.asList(app(5, 505, "com.acme.pos", 1), app(9, 909, "com.acme.old", 2)));
        assertEquals("single", d.getKiosk().getMode());
        assertEquals("com.acme.pos", d.getKiosk().getPinPackage());
        assertEquals(Collections.singletonList("com.acme.pos"), d.getKiosk().getAllowedPackages());
        assertEquals("visible", d.getKiosk().getExitMode());
        assertEquals("LARGE", d.getKiosk().getTheme().getIconSize());
        assertEquals("active", d.getLocation().getMode());
    }

    @Test
    public void kiosk_launcher_when_several_apps_and_main_app_first() {
        DesiredConfig d = DesiredConfigBuilder.build(kioskConfig(), Arrays.asList(app(1, 101, "com.b", 1), app(5, 505, "com.acme.pos", 1)));
        assertEquals("launcher", d.getKiosk().getMode());
        assertEquals(Arrays.asList("com.acme.pos", "com.b"), d.getKiosk().getAllowedPackages());
    }

    @Test
    public void duplicate_package_rows_for_the_main_app_are_deduplicated() {
        DesiredConfig d = DesiredConfigBuilder.build(kioskConfig(), Arrays.asList(app(5, 505, "com.acme.pos", 1), app(6, 606, "com.acme.pos", 1)));
        assertEquals(Collections.singletonList("com.acme.pos"), d.getKiosk().getAllowedPackages());
        assertEquals("single", d.getKiosk().getMode());
    }

    @Test
    public void application_id_equal_to_mainAppId_is_not_the_main_app() {
        // App 505 (id) has version 777; the main app is the row whose usedVersionId is 505.
        DesiredConfig d = DesiredConfigBuilder.build(kioskConfig(),
                Arrays.asList(app(505, 777, "com.decoy", 1), app(5, 505, "com.acme.pos", 1)));
        assertEquals("com.acme.pos", d.getKiosk().getPinPackage());
        assertEquals(Arrays.asList("com.acme.pos", "com.decoy"), d.getKiosk().getAllowedPackages());

        DesiredConfig onlyDecoy = DesiredConfigBuilder.build(kioskConfig(), Arrays.asList(app(505, 777, "com.decoy", 1)));
        assertNull("id match without version match must not pin", onlyDecoy.getKiosk().getPinPackage());
        assertEquals("launcher", onlyDecoy.getKiosk().getMode());
    }

    @Test
    public void kiosk_absent_when_kioskMode_off() {
        Configuration c = kioskConfig(); c.setKioskMode(false);
        DesiredConfig d = DesiredConfigBuilder.build(c, Collections.emptyList());
        assertNull(d.getKiosk());
        assertFalse(DesiredConfigBuilder.canonicalJson(d).contains("kiosk"));
    }

    @Test
    public void app_allowlist_contains_install_apps_and_additional_system_packages() {
        Configuration c = kioskConfig();
        c.setAppAllowlist(true);
        c.setAppAllowlistPackages("com.android.settings, com.vendor.updater\ncom.android.settings");
        DesiredConfig d = DesiredConfigBuilder.build(c, Arrays.asList(
                app(1, 101, "com.acme.pos", 1),
                app(2, 202, "com.acme.hidden", 0),
                app(3, 303, "com.acme.removed", 2)));

        assertTrue(d.getApplications().isEnforceAllowlist());
        assertEquals(Arrays.asList("com.acme.pos", "com.android.settings", "com.vendor.updater"),
                d.getApplications().getAllowedPackages());
        assertEquals(DesiredConfigBuilder.CAPABILITY + "&" + DesiredConfigBuilder.APP_ALLOWLIST_CAPABILITY,
                DesiredConfigBuilder.requiredCapability(d));
    }

    @Test
    public void blocklist_is_explicit_sorted_and_requires_compatible_agent() {
        Configuration c = kioskConfig();
        c.setAppBlocklist(true);
        c.setAppBlocklistPackages("com.example.z, com.example.a\ncom.example.z");
        DesiredConfig d = DesiredConfigBuilder.build(c, Collections.emptyList());
        assertFalse(d.getApplications().isEnforceAllowlist());
        assertEquals(Arrays.asList("com.example.a", "com.example.z"), d.getApplications().getBlockedPackages());
        assertEquals("device.configApply&app.appBlocklist", DesiredConfigBuilder.requiredCapability(d));
        assertTrue(DesiredConfigBuilder.toPayloadJson(d).contains("blockedPackages"));
        c.setAppBlocklist(false);
        DesiredConfig disabled = DesiredConfigBuilder.build(c, Collections.emptyList());
        assertNull(disabled.getApplications().getBlockedPackages());
        assertFalse(DesiredConfigBuilder.toPayloadJson(disabled).contains("blockedPackages"));
        assertEquals(DesiredConfigBuilder.CAPABILITY, DesiredConfigBuilder.requiredCapability(disabled));
        assertNotEquals(d.getRevision(), disabled.getRevision());
    }

    @Test
    public void disabled_app_allowlist_keeps_base_config_capability() {
        DesiredConfig d = DesiredConfigBuilder.build(kioskConfig(), Collections.emptyList());
        assertFalse(d.getApplications().isEnforceAllowlist());
        assertEquals(DesiredConfigBuilder.CAPABILITY, DesiredConfigBuilder.requiredCapability(d));
    }

    @Test
    public void all_policy_capabilities_are_required_together() {
        DesiredConfig d = DesiredConfigBuilder.build(kioskConfig(), Collections.emptyList());
        d.getApplications().setEnforceAllowlist(true);
        d.setAppUsage(new DesiredAppUsage());
        d.setWebAccess(new DesiredWebAccess());
        assertEquals("device.configApply&app.appAllowlist&app.usageLimit&device.webFilter",
                DesiredConfigBuilder.requiredCapability(d));
    }

    @Test
    public void rest_schedule_requires_new_agent_capability() {
        DesiredConfig d = DesiredConfigBuilder.build(kioskConfig(), Collections.emptyList());
        DesiredAppUsage usage = new DesiredAppUsage();
        usage.getSchedules().add(new com.hmdm.rest.json.agent.AppRestSchedule());
        d.setAppUsage(usage);
        assertEquals("device.configApply&app.usageLimit&app.restSchedule", DesiredConfigBuilder.requiredCapability(d));
    }

    @Test
    public void revision_is_stable_and_independent_of_field_order_and_revision_field() {
        DesiredConfig a = DesiredConfigBuilder.build(kioskConfig(), Arrays.asList(app(5, 505, "com.acme.pos", 1)));
        DesiredConfig b = DesiredConfigBuilder.build(kioskConfig(), Arrays.asList(app(5, 505, "com.acme.pos", 1)));
        assertEquals(a.getRevision(), b.getRevision());
        assertEquals(64, a.getRevision().length());
        a.setRevision("tampered");
        assertEquals(b.getRevision(), DesiredConfigBuilder.revision(a));
    }

    /** GOLDEN: any change to canonicalisation changes every device's revision fleet-wide. Update deliberately. */
    @Test
    public void golden_canonical_json_and_revision() {
        DesiredConfig d = DesiredConfigBuilder.build(kioskConfig(), Arrays.asList(app(5, 505, "com.acme.pos", 1)));
        assertEquals(resource("desired-config-kiosk.json"), DesiredConfigBuilder.canonicalJson(d));
        assertEquals(resource("desired-config-kiosk.sha256"), d.getRevision());
    }
}
