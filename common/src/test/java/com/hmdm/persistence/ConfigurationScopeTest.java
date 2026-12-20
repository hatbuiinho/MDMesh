package com.hmdm.persistence;

import com.google.inject.Injector;
import com.hmdm.event.EventService;
import com.hmdm.persistence.domain.Device;
import com.hmdm.persistence.domain.User;
import com.hmdm.persistence.mapper.DeviceMapper;
import com.hmdm.persistence.mapper.UserMapper;
import com.hmdm.rest.json.LookupItem;
import com.hmdm.security.SecurityContext;
import com.hmdm.security.SecurityException;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import java.util.Arrays;
import java.util.Collections;
import static org.junit.Assert.*;
import static org.mockito.Mockito.*;

public class ConfigurationScopeTest {
    private DeviceMapper mapper;
    private DeviceDAO dao;
    private User manager;
    private Device device;

    @Before public void setup() {
        manager = new User();
        manager.setId(5);
        manager.setCustomerId(1);
        manager.setAllConfigAvailable(false);
        manager.setConfigurations(Arrays.asList(new LookupItem(10, "A"), new LookupItem(20, "B")));
        SecurityContext.init(manager);
        mapper = mock(DeviceMapper.class);
        Injector injector = mock(Injector.class);
        when(injector.getAllBindings()).thenReturn(Collections.emptyMap());
        dao = new DeviceDAO(mapper, mock(ApplicationSettingDAO.class), injector, mock(EventService.class), 100);
        device = new Device();
        device.setId(1);
        device.setNumber("device");
        device.setCustomerId(1);
        device.setConfigurationId(10);
        when(mapper.getDeviceById(1)).thenReturn(device);
        when(mapper.getDeviceByNumber("device")).thenReturn(device);
    }

    @After public void cleanup() { SecurityContext.release(); }

    @Test public void directAccessFollowsDeviceConfiguration() {
        assertSame(device, dao.getDeviceById(1));
        assertSame(device, dao.getDeviceByNumber("device"));
        device.setConfigurationId(20);
        assertSame(device, dao.getDeviceById(1));
        device.setConfigurationId(30);
        assertThrows(SecurityException.class, () -> dao.getDeviceById(1));
        assertThrows(SecurityException.class, () -> dao.getDeviceByNumber("device"));
        assertThrows(SecurityException.class, () -> dao.removeDeviceById(1));
        verify(mapper, never()).removeDevice(anyInt());
    }

    @Test public void cannotMoveOrCreateDeviceOutsideAssignedConfigurations() {
        assertThrows(SecurityException.class, () -> dao.updateDeviceConfiguration(1, 30));
        assertThrows(SecurityException.class, () -> dao.updateDeviceConfiguration(1, null));
        verify(mapper, never()).updateDeviceConfiguration(anyInt(), any());
        device.setConfigurationId(30);
        assertThrows(SecurityException.class, () -> dao.insertDevice(device));
        verify(mapper, never()).insertDevice(any());
    }

    @Test public void accountCreationPersistsAssignedConfigurations() {
        UserMapper users = mock(UserMapper.class);
        UserDAO accounts = new UserDAO(users, 2);
        accounts.insert(manager);
        verify(users).insert(manager);
        verify(users).insertUserConfigurationAccess(5, Arrays.asList(10, 20));
    }
}
