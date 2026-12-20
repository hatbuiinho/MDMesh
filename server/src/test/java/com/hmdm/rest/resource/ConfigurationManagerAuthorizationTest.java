package com.hmdm.rest.resource;

import com.hmdm.notification.AgentWakeHub;
import com.hmdm.persistence.*;
import com.hmdm.persistence.domain.*;
import com.hmdm.rest.json.LookupItem;
import com.hmdm.rest.json.Response;
import com.hmdm.rest.resource.support.ConfigAppInstaller;
import com.hmdm.rest.resource.support.ConfigReconciler;
import com.hmdm.security.SecurityContext;
import org.junit.*;
import java.util.Arrays;
import java.util.Collections;
import static org.junit.Assert.*;
import static org.mockito.Mockito.*;

public class ConfigurationManagerAuthorizationTest {
    private AgentAdminResource resource;
    private AgentEnrollmentTokenDAO tokens;
    private AgentCommandDAO commands;
    private UnsecureDAO devices;
    private Device device;

    @Before public void setup() {
        User manager = new User();
        manager.setId(15);
        manager.setCustomerId(1);
        manager.setAllConfigAvailable(false);
        manager.setConfigurations(Arrays.asList(new LookupItem(10, "A"), new LookupItem(20, "B")));
        UserRole role = new UserRole();
        UserRolePermission edit = new UserRolePermission();
        edit.setName("edit_devices");
        role.setPermissions(Collections.singletonList(edit));
        manager.setUserRole(role);
        SecurityContext.init(manager);

        tokens = mock(AgentEnrollmentTokenDAO.class);
        commands = mock(AgentCommandDAO.class);
        devices = mock(UnsecureDAO.class);
        resource = new AgentAdminResource(tokens, commands, devices, mock(AgentWakeHub.class),
                mock(ConfigAppInstaller.class), mock(ConfigReconciler.class));
        device = new Device();
        device.setId(1);
        device.setNumber("device");
        device.setCustomerId(1);
        device.setConfigurationId(30);
        when(devices.getDeviceByNumber("device")).thenReturn(device);
    }

    @After public void cleanup() { SecurityContext.release(); }

    @Test public void commandsAndReadsFollowCurrentDeviceConfiguration() {
        AgentCommand command = new AgentCommand();
        command.setType("device.reboot");
        assertEquals(Response.PERMISSION_DENIED().getStatus(), resource.queueCommand("device", command).getStatus());
        assertEquals(Response.PERMISSION_DENIED().getStatus(), resource.getState("device").getStatus());
        verifyNoInteractions(commands);
        device.setConfigurationId(20);
        assertEquals(Response.ResponseStatus.OK, resource.getState("device").getStatus());
        assertEquals(Response.ResponseStatus.OK, resource.queueCommand("device", command).getStatus());
        verify(commands).insert(any(AgentCommand.class));
    }

    @Test public void enrollTokenRequiresAssignedConfiguration() {
        AgentEnrollmentToken request = new AgentEnrollmentToken();
        assertEquals(Response.PERMISSION_DENIED().getStatus(), resource.mintToken(request).getStatus());
        request.setConfigurationId(30);
        assertEquals(Response.PERMISSION_DENIED().getStatus(), resource.mintToken(request).getStatus());
        verifyNoInteractions(tokens);
        Configuration config = new Configuration();
        config.setId(10);
        config.setCustomerId(1);
        when(devices.getConfigurationById(10)).thenReturn(config);
        request.setConfigurationId(10);
        Response response = resource.mintToken(request);
        assertEquals(Response.ResponseStatus.OK, response.getStatus());
        AgentEnrollmentToken token = (AgentEnrollmentToken) response.getData();
        assertEquals(Integer.valueOf(15), token.getScopedUserId());
        assertEquals(Integer.valueOf(10), token.getConfigurationId());
    }
}
