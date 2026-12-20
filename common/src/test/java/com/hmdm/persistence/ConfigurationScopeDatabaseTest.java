package com.hmdm.persistence;

import com.hmdm.persistence.domain.*;
import com.hmdm.persistence.mapper.AgentEnrollmentTokenMapper;
import com.hmdm.persistence.mapper.DeviceMapper;
import com.hmdm.persistence.mapper.UserMapper;
import com.hmdm.rest.json.LookupItem;
import com.hmdm.security.SecurityContext;
import org.apache.ibatis.mapping.Environment;
import org.apache.ibatis.session.*;
import org.apache.ibatis.transaction.jdbc.JdbcTransactionFactory;
import org.postgresql.ds.PGSimpleDataSource;
import org.junit.*;
import org.w3c.dom.*;
import javax.xml.parsers.DocumentBuilderFactory;
import java.io.File;
import java.sql.*;
import java.util.*;
import java.util.stream.Collectors;
import static org.junit.Assert.*;

public class ConfigurationScopeDatabaseTest {
    @Test public void migrationAssignmentsDeviceListsAndEnrollmentFollowScope() throws Exception {
        String url = System.getenv("CONFIG_SCOPE_TEST_JDBC");
        Assume.assumeTrue("Set CONFIG_SCOPE_TEST_JDBC to an isolated PostgreSQL database", url != null);
        PGSimpleDataSource ds = new PGSimpleDataSource();
        ds.setURL(url);
        ds.setUser("postgres");
        ds.setPassword("scope-test");
        String schema = "scope_test_" + UUID.randomUUID().toString().replace("-", "");
        try (Connection c = ds.getConnection(); Statement s = c.createStatement()) {
            s.execute("CREATE SCHEMA " + schema);
        }
        try {
            ds.setCurrentSchema(schema);
            try (Connection c = ds.getConnection(); Statement s = c.createStatement()) {
                s.execute("CREATE TABLE userRoles(id SERIAL PRIMARY KEY,name TEXT,description TEXT,superadmin BOOLEAN); " +
                        "INSERT INTO userRoles VALUES(1,'Admin','',TRUE),(100,'Existing role','',FALSE); " +
                        "CREATE TABLE permissions(id SERIAL PRIMARY KEY,name TEXT,superadmin BOOLEAN DEFAULT FALSE); " +
                        "INSERT INTO permissions(name) VALUES('configurations'),('applications'),('edit_devices'),('edit_device_desc'),('edit_device_app_settings'),('enroll_devices'),('settings'); " +
                        "CREATE TABLE userRolePermissions(roleId INT REFERENCES userRoles(id),permissionId INT REFERENCES permissions(id)); " +
                        "CREATE TABLE customers(id INT PRIMARY KEY,master BOOLEAN); INSERT INTO customers VALUES(1,FALSE); " +
                        "CREATE TABLE users(id SERIAL PRIMARY KEY,customerId INT,allConfigAvailable BOOLEAN,allDevicesAvailable BOOLEAN,login TEXT,email TEXT,name TEXT,password TEXT,userRoleId INT,passwordReset BOOLEAN,authToken TEXT,passwordResetToken TEXT,authData TEXT,twoFactorSecret TEXT,twoFactorAccepted BOOLEAN,lastLoginFail BIGINT); " +
                        "INSERT INTO users(id,customerId,allConfigAvailable,allDevicesAvailable) VALUES(1,1,FALSE,TRUE),(2,1,TRUE,TRUE); SELECT setval('users_id_seq',2); " +
                        "CREATE TABLE configurations(id INT PRIMARY KEY,name TEXT,mainAppId INT,customerId INT DEFAULT 1); INSERT INTO configurations(id,name,mainAppId) VALUES(10,'A',NULL),(20,'B',NULL),(30,'C',NULL); " +
                        "CREATE TABLE userConfigurationAccess(id SERIAL PRIMARY KEY,userId INT REFERENCES users(id),configurationId INT REFERENCES configurations(id)); " +
                        "CREATE TABLE agentEnrollmentToken(id SERIAL PRIMARY KEY,token TEXT,customerId INT,used BOOLEAN,createdAt BIGINT,expiresAt BIGINT,configurationId INT); " +
                        "CREATE TABLE deviceStatuses(deviceId INT,applicationsStatus TEXT,configFilesStatus TEXT); " +
                        "CREATE TABLE deviceGroups(deviceId INT,groupId INT); CREATE TABLE groups(id INT,name TEXT,customerId INT); CREATE TABLE userDeviceGroupsAccess(id INT,groupId INT,userId INT); " +
                        "CREATE TABLE applications(id INT,pkg TEXT); CREATE TABLE applicationVersions(id INT,applicationId INT,version TEXT); " +
                        "CREATE TABLE devices(id INT PRIMARY KEY,number TEXT,customerId INT,configurationId INT,description TEXT,lastUpdate BIGINT,info TEXT,infojson JSON,imei TEXT,phone TEXT,enrollTime BIGINT,publicIp TEXT,custom1 TEXT,custom2 TEXT,custom3 TEXT,oldNumber TEXT,fastSearch TEXT,hardwareid TEXT); " +
                        "INSERT INTO devices(id,number,customerId,configurationId) VALUES(1,'a',1,10),(2,'b',1,20),(3,'c',1,30),(4,'other',2,10); " +
                        "CREATE FUNCTION mdm_resolve_device_property(TEXT,TEXT) RETURNS TEXT LANGUAGE SQL AS 'SELECT COALESCE($1,$2)'; " +
                        "CREATE FUNCTION mdm_device_permissions_index(TEXT) RETURNS TEXT LANGUAGE SQL AS 'SELECT $1'; " +
                        "CREATE FUNCTION mdm_device_launcher_version(TEXT,TEXT) RETURNS TEXT LANGUAGE SQL AS 'SELECT $1'");
                Document doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(new File("../server/src/main/resources/liquibase/db.changelog.xml"));
                NodeList changes = doc.getElementsByTagName("changeSet");
                boolean migrated = false;
                for (int i = 0; i < changes.getLength(); i++) {
                    Element change = (Element) changes.item(i);
                    if ("configuration-manager-role-v1".equals(change.getAttribute("id"))) {
                        s.execute(change.getElementsByTagName("sql").item(0).getTextContent());
                        migrated = true;
                    }
                }
                assertTrue(migrated);
                try (ResultSet roles = s.executeQuery("SELECT r.id, COUNT(*) FROM userRoles r JOIN userRolePermissions p ON p.roleId=r.id WHERE r.name='Configuration Manager' GROUP BY r.id")) {
                    assertTrue(roles.next());
                    assertTrue(roles.getInt(1) > 100);
                    assertEquals(6, roles.getInt(2));
                }
            }
            org.apache.ibatis.session.Configuration config = new org.apache.ibatis.session.Configuration(
                    new Environment("scope", new JdbcTransactionFactory(), ds));
            config.getTypeAliasRegistry().registerAliases("com.hmdm.persistence.domain");
            config.addMapper(UserMapper.class);
            config.addMapper(DeviceMapper.class);
            config.addMapper(AgentEnrollmentTokenMapper.class);
            try (SqlSession session = new SqlSessionFactoryBuilder().build(config).openSession()) {
                UserMapper users = session.getMapper(UserMapper.class);
                UserRole role = users.findAllUserRoles(false).stream()
                        .filter(r -> "Configuration Manager".equals(r.getName())).findFirst().get();
                User created = new User();
                created.setCustomerId(1);
                created.setLogin("manager");
                created.setUserRole(role);
                created.setAllConfigAvailable(false);
                created.setConfigurations(Arrays.asList(new LookupItem(10, "A"), new LookupItem(20, "B")));
                UserDAO userDAO = new UserDAO(users, 2);
                userDAO.insert(created);
                User admin = new User();
                admin.setCustomerId(1);
                UserRole adminRole = new UserRole();
                adminRole.setSuperAdmin(true);
                admin.setUserRole(adminRole);
                SecurityContext.init(admin);
                try {
                    User saved = userDAO.getUserDetails(created.getId());
                    assertFalse(saved.isAllConfigAvailable());
                    assertEquals(2, saved.getConfigurations().size());
                    assertEquals("Configuration Manager", saved.getUserRole().getName());
                    saved.setConfigurations(Collections.singletonList(new LookupItem(20, "B")));
                    userDAO.updateUserMainDetails(saved);
                    session.clearCache();
                    User reloaded = userDAO.getUserDetails(created.getId());
                    assertEquals(Collections.singletonList(new LookupItem(20, "B")), reloaded.getConfigurations());
                } finally {
                    SecurityContext.release();
                }
                DeviceMapper devices = session.getMapper(DeviceMapper.class);
                users.insertUserConfigurationAccess(1, Arrays.asList(10, 20));
                DeviceSearchRequest search = new DeviceSearchRequest();
                search.setCustomerId(1);
                search.setUserId(1);
                search.setSortBy(DeviceListSortBy.NUMBER);
                assertEquals(Arrays.asList("a", "b"), devices.getAllDevices(search).stream().map(Device::getNumber).collect(Collectors.toList()));
                assertEquals(Long.valueOf(2), devices.countAllDevices(search));
                assertEquals(2, devices.lookupDevices(1, 1, "%", 20).size());
                DeviceSummaryRequest summary = new DeviceSummaryRequest(1, 1, null, null, null, null, null, null, null);
                assertEquals(Long.valueOf(2), devices.countAllDevicesForSummary(summary));
                search.setConfigurationId(30);
                assertTrue(devices.getAllDevices(search).isEmpty());

                AgentEnrollmentTokenMapper tokens = session.getMapper(AgentEnrollmentTokenMapper.class);
                AgentEnrollmentToken token = new AgentEnrollmentToken();
                token.setToken("test"); token.setCustomerId(1); token.setConfigurationId(10); token.setScopedUserId(1);
                tokens.insert(token);
                try (Statement s = session.getConnection().createStatement()) {
                    s.execute("UPDATE devices SET configurationId=30 WHERE id=1");
                    s.execute("DELETE FROM userConfigurationAccess WHERE userId=1 AND configurationId=10");
                }
                session.clearCache();
                search.setConfigurationId(null);
                assertEquals(Collections.singletonList("b"), devices.getAllDevices(search).stream().map(Device::getNumber).collect(Collectors.toList()));
                assertEquals(0, tokens.claim(token.getId(), System.currentTimeMillis()));
                search.setUserId(2);
                assertEquals(Long.valueOf(3), devices.countAllDevices(search));
            }
        } finally {
            ds.setCurrentSchema("public");
            try (Connection c = ds.getConnection(); Statement s = c.createStatement()) {
                s.execute("DROP SCHEMA " + schema + " CASCADE");
            }
        }
    }
}
