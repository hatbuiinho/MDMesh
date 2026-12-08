#!/usr/bin/env python3
"""Interactive ADB enrollment or verified recovery of an existing MDMesh registration."""
import argparse
from contextlib import contextmanager
import getpass
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import time
import tempfile
import urllib.request
import uuid
import urllib.error
import urllib.parse
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = 'com.mdmesh.agent'
ADMIN = PACKAGE + '/com.mdmesh.agent.admin.AdminReceiver'
MIN_REENROLL_VERSION_CODE = 1051


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


release = load_module('mdmesh_release', ROOT / 'scripts/publish-release.py')


def read_env(path):
    # Same literal quoting rules as release-env; never source shell commands.
    result = {}
    for number, line in enumerate(path.read_text(encoding='utf-8-sig').splitlines(), 1):
        match = re.match(r'^\s*(?:export\s+)?(MDM_BASE_URL|MDM_ADMIN_USERNAME|MDM_ADMIN_PASSWORD)\s*=(.*)$', line)
        if not match:
            continue
        key, value = match[1], match[2].strip()
        if value.startswith(('"', "'")):
            end = value.find(value[0], 1)
            if end < 0 or (value[end + 1:].strip() and not value[end + 1:].lstrip().startswith('#')):
                raise ValueError(f'Gia tri .env khong hop le o dong {number}.')
            value = value[1:end]
        else:
            value = re.split(r'\s+#', value, maxsplit=1)[0].rstrip()
        result[key] = value
    return result


def ask(label, default=''):
    if not sys.stdin.isatty():
        raise ValueError('Script tuong tac can terminal. Chay truc tiep lenh trong Terminal.')
    return input(f'{label}' + (f' [{default}]' if default else '') + ': ').strip() or default


def validate_url(base):
    url = urllib.parse.urlsplit(base)
    if (url.scheme != 'https' or not url.hostname or url.username or url.password
            or url.query or url.fragment or not base.isascii()
            or re.search(r'[\s%\x00-\x1f]', base)):
        raise ValueError('URL phai la HTTPS, khong chua thong tin dang nhap, query, fragment hoac ky tu escape.')
    return base.rstrip('/')


def login(client, username, password):
    options = client.request('public/auth/options') or {}
    if options.get('publicKey'):
        raise ValueError('Server bat RSA login; helper chua ho tro che do nay.')
    user = client.request('public/auth/login', json.dumps({
        'login': username, 'password': hashlib.md5(password.encode()).hexdigest().upper(),
    }).encode()) or {}
    if user.get('passwordReset') or user.get('twoFactor'):
        raise ValueError('Tai khoan yeu cau doi mat khau hoac xac thuc hai buoc.')


def mint_token(client):
    result = client.request('private/agent/v1/token', b'{}') or {}
    token = result.get('token', '')
    if not re.fullmatch(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', token):
        raise ValueError('API khong tra ve enrollment token hop le.')
    return token


def newest_published(client):
    catalog = client.request('private/agent/v1/releases') or []
    if not isinstance(catalog, list):
        raise ValueError('Danh sach release tu server khong hop le.')
    candidates = [r for r in catalog if isinstance(r, dict)
                  and r.get('packageName') == PACKAGE
                  and type(r.get('versionCode')) is int and r['versionCode'] > 0]
    if not candidates:
        raise ValueError('Server chua co APK release com.mdmesh.agent da publish.')
    highest = max(r['versionCode'] for r in candidates)
    newest = [r for r in candidates if r['versionCode'] == highest]
    if len({r.get('sha256') for r in newest}) != 1:
        raise ValueError('Server co nhieu APK khac nhau cung versionCode moi nhat; kiem tra catalog release.')
    selected = newest[0]
    if not re.fullmatch(r'[0-9a-fA-F]{64}', selected.get('sha256', '')):
        raise ValueError('Release tren server thieu SHA256 hop le.')
    return selected


def download_apk(metadata, destination, opener=None):
    url = metadata.get('url', '')
    parsed = urllib.parse.urlsplit(url)
    if (parsed.scheme != 'https' or not parsed.hostname or parsed.username
            or parsed.password or parsed.fragment):
        raise ValueError('URL APK tren server phai la HTTPS hop le.')
    # APK files are public. Do not forward the admin session to download hosts.
    opener = opener or urllib.request.build_opener(release.NoRedirect())
    digest = hashlib.sha256()
    size = 0
    with opener.open(urllib.request.Request(url), timeout=180) as response, destination.open('wb') as output:
        while True:
            chunk = response.read(65536)
            if not chunk:
                break
            size += len(chunk)
            if size > 128 * 1024 * 1024:
                raise ValueError('APK tai ve vuot qua 128 MiB.')
            digest.update(chunk)
            output.write(chunk)
    if not size or digest.hexdigest() != metadata['sha256'].lower():
        destination.unlink(missing_ok=True)
        raise ValueError('APK tai ve khong khop SHA256 cua release; dung truoc khi cai.')
    return destination


class AccountsBlockDeviceOwner(ValueError):
    """Android explicitly rejected Device Owner because accounts remain."""


class Device:
    def __init__(self, adb, serial):
        self.adb, self.serial = adb, serial

    def run(self, *args):
        result = subprocess.run([self.adb, '-s', self.serial, *args], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180)
        if result.returncode:
            command = shlex.split(args[1]) if args[0] == 'shell' else list(args)
            # Never expose text-input argv or stderr (the token can be echoed by Android).
            if command[:2] == ['input', 'text']:
                raise ValueError('ADB khong nhap duoc du lieu tren thiet bi; mo khoa man hinh roi thu lai.')
            detail = (result.stderr + '\n' + result.stdout).strip()
            if command[:2] == ['uiautomator', 'dump']:
                # Android can write the XML successfully and exit nonzero during UI transitions.
                if re.search(r'UI (?:hierchary|hierarchy) dumped to:', detail, re.IGNORECASE):
                    return detail
                raise ValueError('UI Automator chua doc duoc man hinh: ' + detail[:300])
            if command[:2] == ['dpm', 'set-device-owner'] and 'already some accounts' in detail:
                raise AccountsBlockDeviceOwner('Khong the thiet lap Device Owner vi thiet bi dang co tai khoan. '
                                 '\n' + self.account_diagnostics())
            label = ' '.join(command[:2])
            raise ValueError(f'ADB that bai o buoc {label}: {detail[:2000] or "khong co thong bao tu Android"}')
        if args[0] == 'shell' and shlex.split(args[1])[:2] == ['uiautomator', 'dump']:
            # Android 9 can report a null accessibility root on stderr with rc=0.
            return result.stdout + result.stderr
        return result.stdout

    def shell(self, *args):
        return self.run('shell', shlex.join(args))

    def current_accounts(self):
        dump = self.shell('dumpsys', 'account')
        accounts = []
        user, user_name = None, 'khong ro'
        if not re.search(r'(?m)^\s*Accounts:\s*\d+\s*$', dump):
            raise ValueError('Android khong tra danh sach tai khoan doc duoc; khong the ket luan la khong co tai khoan.')
        for line in dump.splitlines():
            header = re.match(r'\s*User UserInfo\{(\d+):(.+):[0-9a-fA-F]+\}:?', line)
            if header:
                user, user_name = header.groups()
            account = re.fullmatch(r'\s*Account \{name=(.*), type=([^}]+)\}\s*', line)
            if account:
                name, kind = account.groups()
                accounts.append({'user': user, 'user_name': user_name, 'name': name, 'type': kind})
        counts = sum(map(int, re.findall(r'(?m)^\s*Accounts:\s*(\d+)\s*$', dump)))
        if counts != len(accounts):
            raise ValueError('Danh sach tai khoan bi an hoac khong day du; thu mo khoa dien thoai va kiem tra lai.')
        return accounts

    @staticmethod
    def account_label(account):
        labels = {'com.hihonor.id': 'HONOR ID', 'com.huawei.hwid': 'HUAWEI ID',
                  'com.whatsapp': 'WhatsApp', 'com.google': 'Google', 'com.zing.zalo': 'Zalo',
                  'com.samsung.android.mobileservice': 'Samsung account'}
        name = account['name']
        if re.fullmatch(r'[Xx*•]+', name):
            name = 'Android da an ten dang nhap'
        return (f"{labels.get(account['type'], 'Ung dung/loai tai khoan chua nhan dien')} | "
                f"{account['type']} | {name} | user {account['user']} ({account['user_name']})")

    def open_account_settings(self, account):
        user = account['user']
        if user is None or not user.isdigit():
            raise ValueError('Khong xac dinh duoc user chua tai khoan; hay mo Cai dat thu cong.')
        # No private OEM activities or fabricated account names (OEMs can mask names).
        # Open the provider's settings when available, otherwise the account list.
        manufacturer = account['type'] in ('com.hihonor.id', 'com.huawei.hwid')
        actions = []
        if manufacturer:
            actions.extend([('android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-p', account['type']),
                            ('android.settings.SETTINGS',)])
        else:
            actions.extend([('android.settings.SYNC_SETTINGS',), ('android.settings.SETTINGS',)])
        for action in actions:
            try:
                output = self.shell('am', 'start', '--user', user, '-a', *action)
                if re.search(r'(?i)error:|exception|unable to resolve|permission denial', output):
                    continue
                if action[0] == 'android.intent.action.MAIN':
                    print('Da mo ung dung tai khoan hang; tim muc Dang xuat.')
                elif action[0] == 'android.settings.SYNC_SETTINGS':
                    print('Da mo danh sach tai khoan. Chon dung loai/tai khoan tren dien thoai.')
                else:
                    print('Da mo Cai dat chung; tim Tai khoan hoac tai khoan hang.')
                return
            except (ValueError, subprocess.TimeoutExpired, OSError):
                continue
        raise ValueError('Khong mo duoc Cai dat cho user/profile nay. Mo khoa va mo Cai dat thu cong trong dung profile.')

    def assist_accounts(self, enrolling=False):
        print('Ho tro go tai khoan: ban thao tac va xac nhan tren dien thoai. '
              'Script chi mo Cai dat va doc lai danh sach; khong xoa du lieu/go ung dung.')
        while True:
            accounts = self.current_accounts()
            if not accounts:
                print('Khong thay tai khoan trong lan kiem tra nay. ' +
                      ('Dang tiep tuc thiet lap Device Owner...' if enrolling else
                       'Chon 1 trong menu chinh de Android kiem tra Device Owner.'))
                return True
            for index, account in enumerate(accounts, 1):
                print(f'  {index}. {self.account_label(account)}')
            choice = ask('Chon tai khoan (r: tai lai, q: dung enroll)' if enrolling else
                         'Chon tai khoan (r: tai lai, q: thoat)', 'q').lower()
            if choice == 'q':
                return False
            if choice == 'r':
                continue
            if not choice.isdigit() or not 1 <= int(choice) <= len(accounts):
                print('Lua chon khong hop le.')
                continue
            account = accounts[int(choice) - 1]
            print('Dang xu ly: ' + self.account_label(account))
            if account['type'] == 'com.whatsapp':
                print('Chi go tai khoan dong bo Android; KHONG chon Xoa tai khoan WhatsApp. '
                      'Ung dung co the tao lai tai khoan. Sao luu chat truoc khi can nhac go ung dung.')
            elif account['type'] in ('com.hihonor.id', 'com.huawei.hwid'):
                print('Dang xuat tai khoan hang trong Cai dat; nhap mat khau/xac thuc tren dien thoai neu duoc yeu cau.')
            try:
                self.open_account_settings(account)
            except ValueError as error:
                print(str(error))
            ask('Xu ly tren dien thoai xong, nhan Enter de kiem tra lai')
            remaining = self.current_accounts()
            # Masked login names cannot identify an individual account reliably.
            before = sum(a['user'] == account['user'] and a['type'] == account['type'] for a in accounts)
            after = sum(a['user'] == account['user'] and a['type'] == account['type'] for a in remaining)
            if after == 0:
                print('Khong con tai khoan loai nay trong user/profile da chon o lan kiem tra nay.')
            elif after < before:
                print(f'So tai khoan cung loai da giam: {before} -> {after}; van con tai khoan can xu ly.')
            else:
                print('Van con tai khoan cung loai trong user/profile da chon; chua xac nhan go thanh cong (co the da tu tao lai).')

    def ensure_device_owner(self):
        while True:
            try:
                self.shell('dpm', 'set-device-owner', ADMIN)
                if not self.is_owner():
                    raise ValueError('Android chua xac nhan MDMesh la Device Owner; dung enroll de kiem tra.')
                return True
            except AccountsBlockDeviceOwner:
                print('Android chua cho phep thiet lap Device Owner vi con tai khoan. '
                      'APK da cai; xu ly tai khoan xong se tiep tuc tai buoc nay.')
                while True:
                    choice = ask('1: ho tro go tai khoan, r: thu lai Device Owner, q: dung enroll', '1').lower()
                    if choice == 'q':
                        return False
                    if choice == 'r':
                        break
                    if choice == '1':
                        if not self.assist_accounts(enrolling=True):
                            return False
                        break
                    print('Lua chon khong hop le.')

    def account_diagnostics(self):
        """Read current accounts only; never print dump history, sessions or tokens."""
        lines = ['Tai khoan Android (khong phai tai khoan admin MDMesh):']
        accounts = None
        try:
            accounts = self.current_accounts()
            for account in accounts:
                lines.append('  - ' + self.account_label(account))
            if not accounts:
                lines.append('  Khong thay tai khoan Android trong lan kiem tra nay.')
        except (ValueError, subprocess.TimeoutExpired, OSError):
            lines.append('  Khong doc duoc day du danh sach tai khoan; khong the ket luan la khong co tai khoan.')
        try:
            users = self.shell('pm', 'list', 'users')
            for uid, name in re.findall(r'UserInfo\{(\d+):(.+):[0-9a-fA-F]+\}', users):
                lines.append(f'  Android user/profile: {uid} ({name})')
        except (ValueError, subprocess.TimeoutExpired, OSError):
            lines.append('  Khong doc duoc danh sach Android user/profile.')
        if accounts:
            kinds = {account['type'] for account in accounts}
            lines.append('Go tai khoan duoc liet ke trong dung user/profile, roi kiem tra lai.')
            if kinds & {'com.hihonor.id', 'com.huawei.hwid'}:
                lines.append('HONOR/HUAWEI ID: vao muc tai khoan hang o dau man hinh Cai dat de dang xuat.')
            if 'com.whatsapp' in kinds:
                lines.append('WhatsApp co the tao lai tai khoan dong bo. Khong chon Xoa tai khoan WhatsApp; '
                             'sao luu va kiem tra khoi phuc chat truoc khi can nhac go ung dung.')
            lines.append('Trong menu chinh, chon 3 de mo Cai dat va duoc ho tro go tai khoan.')
        elif accounts is not None:
            lines.append('Khong can go tai khoan o buoc nay. Trong menu chinh, chon 1 de cai APK va enroll; '
                         'Android se kiem tra cac dieu kien Device Owner con lai.')
        else:
            lines.append('Mo khoa dien thoai va user/profile, kiem tra ket noi ADB roi thu lai.')
        lines.append('Trong menu chinh, chon 2 de kiem tra lai tai khoan.')
        return '\n'.join(lines)

    def is_owner(self):
        policy = self.shell('dumpsys', 'device_policy')
        section = re.search(r'Device Owner:(.*?)(?=\n\s*User ID:|\n\s*Profile Owner|\Z)', policy, re.S)
        return bool(section and ADMIN in section[1])

    def phone_name(self):
        user = self.shell('am', 'get-current-user').strip()
        if not user.isdigit():
            raise ValueError('Khong xac dinh duoc user Android hien tai.')
        sources = [
            ('settings', 'get', 'global', 'device_name'),
            ('settings', '--user', user, 'get', 'secure', 'bluetooth_name'),
            ('getprop', 'ro.product.model'),
        ]
        for command in sources:
            value = self.shell(*command).strip()
            if value and value.lower() != 'null':
                # Keep Unicode names; remove line breaks/control characters for display and API.
                value = ' '.join(''.join(c if c.isprintable() else ' ' for c in value).split())
                if value:
                    return value[:255]
        raise ValueError('Khong doc duoc ten dien thoai hoac model; chua tao token enroll.')

    def grant_special_access(self):
        user = self.shell('am', 'get-current-user').strip()
        if not user.isdigit():
            raise ValueError('Khong xac dinh duoc user Android hien tai.')
        sdk = int(self.shell('getprop', 'ro.build.version.sdk').strip())
        operations = [('GET_USAGE_STATS', 'Usage Access', 'android.settings.USAGE_ACCESS_SETTINGS')]
        if sdk >= 31:
            operations.append(('SCHEDULE_EXACT_ALARM', 'Chuong bao va loi nhac',
                               'android.settings.REQUEST_SCHEDULE_EXACT_ALARM'))
        for operation, label, action in operations:
            self.grant_appop(user, operation, label, action)
        if sdk < 31:
            print('Android duoi 12: khong can cap rieng quyen Chuong bao va loi nhac.', flush=True)

        self.grant_location_access(user, sdk)

    def appop_allowed(self, user, operation):
        state = self.shell('appops', 'get', '--user', user, PACKAGE, operation)
        return bool(re.search(r'(?m)^\s*' + re.escape(operation) + r':\s*allow\b', state))

    def grant_appop(self, user, operation, label, action):
        try:
            self.shell('appops', 'set', '--user', user, PACKAGE, operation, 'allow')
        except ValueError as error:
            if 'MANAGE_APP_OPS_MODES' not in str(error):
                raise
            while not self.appop_allowed(user, operation):
                print(f'Android chan ADB cap {label}. Hay cho phep MDMesh Agent trong Cai dat tren dien thoai.',
                      flush=True)
                result = self.shell('am', 'start', '-W', '--user', user, '-a', action, '-d', 'package:' + PACKAGE)
                if 'Error:' in result:
                    self.shell('am', 'start', '-W', '--user', user, '-a', 'android.settings.SETTINGS')
                elif operation == 'SCHEDULE_EXACT_ALARM' and self.exact_alarm_enabled_in_settings():
                    break
                if ask('Nhan Enter sau khi da bat quyen de kiem tra lai, q de dung', 'r').lower() == 'q':
                    raise ValueError(f'Da dung truoc khi Android xac nhan quyen {label}.')
            print(f'Da xac minh: {label}', flush=True)
            return
        if not self.appop_allowed(user, operation):
            raise ValueError(f'Android chua xac nhan quyen {label} da duoc cho phep.')
        print(f'Da cap va xac minh: {label}', flush=True)

    def exact_alarm_enabled_in_settings(self):
        # Some Android versions allow exact alarms with appops in its default mode.
        # Verify the actual toggle on the package-specific Settings screen we just opened.
        windows = self.shell('dumpsys', 'window')
        if not re.search(r'mCurrentFocus=Window\{[^\n}]*\scom\.android\.settings/[^\n}]*\$AlarmsAndRemindersAppActivity\}', windows):
            return False
        try:
            nodes = self.nodes()
        except ValueError:
            return False
        switches = [node for node in nodes if node.get('package') == 'com.android.settings'
                    and node.get('resource-id') == 'android:id/switch_widget'
                    and node.get('checkable') == 'true']
        return len(switches) == 1 and switches[0].get('checked') == 'true'

    def grant_location_access(self, user, sdk):
        permissions = ['ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION']
        if sdk >= 29:
            permissions.append('ACCESS_BACKGROUND_LOCATION')
        def granted_permissions():
            # Inspect runtime grants for this user, never requested permissions or another user.
            package_state = self.shell('dumpsys', 'package', PACKAGE)
            user_state = re.search(r'(?ms)^\s*User ' + re.escape(user)
                                   + r':(.*?)(?=^\s*User \d+:|\Z)', package_state)
            return set(re.findall(r'android\.permission\.(\w+):\s*granted=true\b',
                                  user_state[1] if user_state else ''))

        granted = granted_permissions()
        for permission in permissions:
            if permission in granted:
                continue
            try:
                self.shell('pm', 'grant', '--user', user, PACKAGE, 'android.permission.' + permission)
            except ValueError as error:
                # Device Owner may grant and policy-fix the permission between our read and grant.
                granted = granted_permissions()
                if permission not in granted:
                    if 'GRANT_RUNTIME_PERMISSIONS' not in str(error):
                        raise
                    while not set(permissions).issubset(granted):
                        self.shell('am', 'start', '-W', '--user', user, '-a',
                                   'android.settings.APPLICATION_DETAILS_SETTINGS', '-d', 'package:' + PACKAGE)
                        print('Android chan ADB cap quyen vi tri. Vao Quyen > Vi tri, chon Luon cho phep '
                              'va bat Vi tri chinh xac cho MDMesh Agent.', flush=True)
                        if ask('Nhan Enter de kiem tra quyen vi tri, q de dung', 'r').lower() == 'q':
                            raise ValueError('Da dung truoc khi xac minh quyen vi tri.')
                        granted = granted_permissions()
                    break
        granted = granted_permissions()
        for permission in permissions:
            if permission not in granted:
                raise ValueError(f'Android chua xac nhan quyen vi tri {permission} da duoc cap.')
        self.enable_location(user, sdk)
        print('Da cap va xac minh: vi tri chinh xac, vi tri nen (Android 10+) va bat GPS.', flush=True)

    def enable_location(self, user, sdk):
        def read_location_mode():
            return self.shell('settings', '--user', user, 'get', 'secure', 'location_mode').strip()

        def read_location_command():
            try:
                state = self.shell('cmd', 'location', 'is-location-enabled', '--user', user).strip()
            except ValueError as error:
                if 'unknown command' not in str(error).lower():
                    raise
                state = ''
            if state in ('true', 'false'):
                return state == 'true'
            # Some Android builds expose the setter but omit the status command.
            return read_location_mode() in ('1', '3')

        def enable_location_command():
            result = self.shell('cmd', 'location', 'set-location-enabled', 'true', '--user', user)
            if 'unknown command' in result.lower():
                raise ValueError(result.strip())

        def write_location_mode():
            self.shell('settings', '--user', user, 'put', 'secure', 'location_mode', '3')

        write_enabled = enable_location_command if sdk >= 30 else write_location_mode
        read_enabled = read_location_command if sdk >= 30 else lambda: read_location_mode() == '3'
        try:
            try:
                write_enabled()
            except ValueError as error:
                if sdk < 30 or 'unknown command' not in str(error).lower():
                    raise
                read_enabled = lambda: read_location_mode() in ('1', '3')
                if not read_enabled():
                    write_location_mode()
        except ValueError as error:
            if 'WRITE_SECURE_SETTINGS' not in str(error):
                raise
            while not read_enabled():
                self.shell('am', 'start', '-W', '--user', user, '-a', 'android.settings.LOCATION_SOURCE_SETTINGS')
                print('Android chan ADB bat GPS. Hay bat Vi tri tren dien thoai.', flush=True)
                if ask('Nhan Enter de kiem tra GPS, q de dung', 'r').lower() == 'q':
                    raise ValueError('Da dung truoc khi xac minh dich vu vi tri/GPS.')
            return
        if not read_enabled():
            raise ValueError('Android chua xac nhan da bat dich vu vi tri/GPS.')

    def nodes(self):
        # Immediately after opening an Activity Android may still be replacing
        # its accessibility window. A successful dump can then be empty.
        last_error = 'cay giao dien rong'
        for attempt in range(6):
            try:
                nodes = self._dump_nodes()
                if nodes:
                    return nodes
            except (ValueError, ET.ParseError) as error:
                if isinstance(error, ValueError) and not str(error).startswith('UI Automator'):
                    raise
                last_error = str(error)
                if attempt == 0 and 'null root node' in last_error:
                    self.recover_agent_focus()
            if attempt < 5:
                time.sleep(2)
        raise ValueError('UI Automator khong doc duoc giao dien sau 6 lan thu. '
                         'Mo khoa thiet bi, giu Agent o phia truoc va thu lai. ' + last_error)

    def recover_agent_focus(self):
        # Never send navigation keys to a lock screen, dialog, or another app.
        windows = self.shell('dumpsys', 'window', 'windows')
        if not re.search(r'mCurrentFocus=Window\{[^\n}]*\s'
                         + re.escape(PACKAGE) + r'/com\.mdmesh\.agent\.MainActivity\}', windows):
            return
        ime = self.shell('dumpsys', 'input_method')
        if re.search(r'\bmInputShown=true\b', ime):
            self.shell('input', 'keyevent', 'KEYCODE_BACK')
        # Move focus without activating any button or submitting the form.
        self.shell('input', 'keyevent', 'KEYCODE_TAB')

    def _dump_nodes(self):
        # Some Android builds only print a success message for /dev/tty and
        # discard the XML. Use a unique temporary file, read it, then remove it.
        remote = '/data/local/tmp/mdmesh-ui-' + uuid.uuid4().hex + '.xml'
        try:
            status = self.shell('uiautomator', 'dump', remote)
            if 'ERROR:' in status:
                raise ValueError('UI Automator chua doc duoc man hinh: ' + status.strip()[:300])
            output = self.run('exec-out', 'cat', remote)
        finally:
            try:
                self.shell('rm', '-f', remote)
            except (ValueError, OSError, subprocess.SubprocessError):
                pass
        start, end = output.find('<hierarchy'), output.rfind('</hierarchy>')
        if start < 0 or end < 0:
            raise ValueError('UI Automator khong tra ve XML giao dien hop le. Kiem tra Agent dang o phia truoc va thu lai.')
        return list(ET.fromstring(output[start:end + len('</hierarchy>')]).iter('node'))

    def scroll(self, upward=False):
        size = re.findall(r'(\d+)x(\d+)', self.shell('wm', 'size'))[-1]
        width, height = map(int, size)
        # Stay inside app content, above the bottom navigation, and move less
        # than a screen so short forms/fields cannot be skipped.
        y1, y2 = int(height * .7), int(height * .45)
        if upward:
            y1, y2 = y2, y1
        self.shell('input', 'swipe', str(width // 2), str(y1), str(width // 2), str(y2), '350')

    def find(self, predicate):
        for _ in range(6):
            for node in self.nodes():
                if predicate(node):
                    bounds = list(map(int, re.findall(r'\d+', node.get('bounds', ''))))
                    if len(bounds) == 4 and bounds[2] > bounds[0] and bounds[3] > bounds[1]:
                        return node
            self.scroll()
        raise ValueError('Khong tim thay truong can thao tac. Giu Agent o tab Tong quan, mo khoa man hinh roi thu lai. Khong tao them token tu dong.')

    def enrollment_state(self):
        """Inspect the visible form or support details without reading private app storage."""
        identifiers, servers = set(), set()
        expanded = False
        home_selected = False
        self.scroll(upward=True)
        for _ in range(10):
            nodes = self.nodes()
            if not home_selected:
                home = next((n for n in nodes if n.get('text') == 'T\u1ed5ng quan'), None)
                home_selected = True
                if home is not None:
                    self.tap(home)
                    self.scroll(upward=True)
                    continue
            for node in nodes:
                if node.get('resource-id') == PACKAGE + ':id/enrollment_server':
                    return {'kind': 'new'}
                text = node.get('text', '').strip()
                if re.fullmatch(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', text):
                    identifiers.add(text)
                if re.fullmatch(r'https://[^\s]+', text):
                    servers.add(text.rstrip('/'))
            if len(identifiers) == 1 and len(servers) == 1:
                return {'kind': 'existing', 'deviceId': next(iter(identifiers)), 'server': next(iter(servers))}
            toggle = next((n for n in nodes if n.get('text', '').startswith('Th\xf4ng tin h\u1ed7 tr\u1ee3')
                           and n.get('text', '').endswith('+')), None)
            if toggle is not None and not expanded:
                self.tap(toggle)
                expanded = True
                continue
            self.scroll()
        raise ValueError('Khong thay form dang ky hoac thong tin ho tro cua Agent. '
                         'Mo tab Tong quan va mo khoa man hinh; chua tao token hay xoa du lieu.')

    def tap(self, node):
        x1, y1, x2, y2 = map(int, re.findall(r'\d+', node.get('bounds', '')))
        self.shell('input', 'tap', str((x1 + x2) // 2), str((y1 + y2) // 2))

    @contextmanager
    def enrollment_keyboard(self):
        """Temporarily use an enabled Latin keyboard; preserve the user's IME choice."""
        user = self.shell('am', 'get-current-user').strip()
        if not user.isdigit():
            raise ValueError('Khong xac dinh duoc user Android hien tai.')
        current = self.shell('settings', '--user', user, 'get', 'secure', 'default_input_method').strip()
        if not current or current == 'null':
            raise ValueError('Khong doc duoc ban phim hien tai; chua nhap du lieu enroll.')
        candidates = (
            'com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME',
            'com.android.inputmethod.latin/.LatinIME',
            'com.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME',
        )
        if current in candidates:
            yield
            return
        try:
            enabled = set(self.shell('ime', 'list', '-s').splitlines())
        except ValueError as error:
            if 'WRITE_SECURE_SETTINGS' not in str(error):
                raise
            enabled = set()
        target = next((ime for ime in candidates if ime in enabled), None)
        if target is None:
            yield
            return
        try:
            # Older Android supports ime set only for the current foreground user.
            self.shell('ime', 'set', target)
        except ValueError as error:
            if 'WRITE_SECURE_SETTINGS' not in str(error):
                raise
            yield
            return
        print('Tam chuyen ban phim de nhap URL/token enroll; se khoi phuc ban phim cu.', flush=True)
        try:
            selected = self.shell('settings', '--user', user, 'get', 'secure', 'default_input_method').strip()
            if selected != target:
                raise ValueError('Android chua xac nhan chuyen ban phim; chua nhap du lieu enroll.')
            yield
        finally:
            self.shell('ime', 'set', current)
            restored = self.shell('settings', '--user', user, 'get', 'secure', 'default_input_method').strip()
            if restored != current:
                raise ValueError('Chua khoi phuc duoc ban phim cu; hay chon lai ban phim trong Cai dat Android.')

    def fill(self, name, text):
        node = self.find(lambda n: n.get('resource-id') == PACKAGE + ':id/' + name)
        self.tap(node)
        self.shell('input', 'keyevent', 'KEYCODE_MOVE_END')
        self.shell('input', 'keyevent', *(['KEYCODE_DEL'] * (len(node.get('text', '')) + 1)))
        self.shell('input', 'text', text)
        # Some Android 9 IMEs become the active accessibility window without
        # exposing a root. Dismiss the IME before reading/verifying the form.
        self.shell('input', 'keyevent', 'KEYCODE_BACK')
        # Leave the EditText as well: on older Android builds the focused
        # editor can retain a stale accessibility root even after IME closes.
        # Tab moves focus normally; it does not submit the enrollment form.
        self.shell('input', 'keyevent', 'KEYCODE_TAB')
        # Confirm text before submitting a one-time token.
        actual = self.find(lambda n: n.get('resource-id') == PACKAGE + ':id/' + name)
        if actual.get('text') != text:
            raise ValueError('Khong dien duoc du lieu chinh xac tren thiet bi; dung truoc khi gui dang ky. '
                             'Neu dung Laban Key/bo go tieng Viet, hay chuyen sang ban phim tieng Anh '
                             '(Gboard/Android), tat tu sua va thu lai.')


def set_default_device_name(device, client, base, name, state=None):
    state = state or device.enrollment_state()
    if state.get('kind') != 'existing' or state.get('server', '').rstrip('/') != base.rstrip('/'):
        raise ValueError('Da enroll nhung chua xac dinh duoc device tren dung server de dat ten. Khong enroll lai.')
    path = 'private/devices/number/' + urllib.parse.quote(state['deviceId'], safe='')
    row = client.request(path)
    if (not isinstance(row, dict) or row.get('number') != state['deviceId']
            or type(row.get('id')) is not int or row['id'] <= 0):
        raise ValueError('Da enroll nhung API chua tra ve dung device de dat ten. Khong enroll lai.')
    if (row.get('description') or '').strip():
        print('Giu nguyen ten device da co tren MDMesh.', flush=True)
        return
    endpoint = f"private/devices/{row['id']}/description"
    client.request(endpoint, name.encode('utf-8'), content_type='text/plain; charset=utf-8')
    saved = client.request(path) or {}
    if saved.get('description') != name:
        raise ValueError('Da enroll nhung chua xac minh duoc ten device da luu. Khong enroll lai.')
    print(f'Da dat ten device: {name}', flush=True)


def wait_for_registration(device, client, base, timeout=60, previous_id=None):
    """Confirm registration independently of the next periodic check-in."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            state = device.enrollment_state()
        except ValueError as error:
            if not str(error).startswith(('UI Automator', 'Khong thay form')):
                raise
            time.sleep(2)
            continue
        if state.get('kind') == 'existing':
            if state.get('server', '').rstrip('/') != base.rstrip('/'):
                raise ValueError('Agent dang luu may chu khac voi may chu da chon; khong dang ky lai.')
            if state['deviceId'] == previous_id:
                time.sleep(2)
                continue
            row = client.request('private/devices/number/' + urllib.parse.quote(state['deviceId'], safe=''))
            if (isinstance(row, dict) and row.get('number') == state['deviceId']
                    and type(row.get('id')) is int and row['id'] > 0 and device.is_owner()):
                return state
        time.sleep(2)
    raise ValueError('Chua xac minh duoc dang ky tren Agent va server trong thoi gian cho. '
                     'Neu Agent da co ma thiet bi, khong enroll lai de tranh tao token thua.')


def require_missing_registration(client, state, base):
    if state.get('kind') != 'existing' or state.get('server', '').rstrip('/') != base.rstrip('/'):
        raise ValueError('Can ma dang ky cu tren dung server. Neu Agent chua dang ky, chon muc 1.')
    device_id = urllib.parse.quote(state['deviceId'], safe='')
    for path, missing in (
        ('private/devices/number/' + device_id, 'error.notfound.device'),
        (f'private/agent/v1/devices/{device_id}/state', 'error.agent.device.unknown'),
    ):
        try:
            client.request(path)
        except release.ApiError as error:
            if error.code == missing:
                continue
            raise
        raise ValueError('Server van nhan dien ma dang ky cu. Hay dong bo thiet bi hien co.')


def open_agent(device):
    device.shell('am', 'start', '-W', '-n', PACKAGE + '/com.mdmesh.agent.MainActivity',
                 '--ei', 'agentDestination', '0')


def submit_reenrollment(device, client):
    def recovery_button(node):
        return node.get('class') == 'android.widget.Button' and node.get('text') == 'Đăng ký lại thiết bị'

    # Start above the form, then check both controls before requesting a single-use token.
    for _ in range(10):
        if any(node.get('text') == 'TRẠNG THÁI THIẾT BỊ' for node in device.nodes()):
            break
        device.scroll(upward=True)
    try:
        device.find(lambda n: n.get('resource-id') == PACKAGE + ':id/enrollment_token')
        device.find(recovery_button)
    except ValueError as error:
        raise ValueError('Agent chua hien form Dang ky lai. Can APK ho tro dang ky lai va '
                         'Agent nhan phan hoi tu choi thong tin dang ky cu. Chua tao token.') from error
    device.scroll(upward=True)
    device.find(lambda n: n.get('resource-id') == PACKAGE + ':id/enrollment_token')
    print('Dang tao token moi...', flush=True)
    device.fill('enrollment_token', mint_token(client))
    device.tap(device.find(recovery_button))
    print('Da gui dang ky. Dang cho Agent xac nhan...', flush=True)


def wait_for_reenrollment_checkin(client, state, timeout=60):
    path = 'private/agent/v1/devices/' + urllib.parse.quote(state['deviceId'], safe='') + '/state'
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        snapshot = client.request(path) or {}
        if (snapshot.get('updatedAt') or 0) > 0:
            return
        time.sleep(2)
    raise ValueError('Da dang ky lai nhung chua thay check-in tren server. Kiem tra mang va trang thai Agent.')


def verify_existing_enrollment(device, client, state, base, timeout=60):
    """Prove a fresh authenticated check-in before reporting idempotent recovery as success."""
    if state['server'].rstrip('/') != base.rstrip('/'):
        raise ValueError('Agent dang luu may chu khac voi may chu da chon. '
                         'Kiem tra Thong tin ho tro trong Agent; khong ghi de dang ky hoac tao token moi.')
    path = 'private/agent/v1/devices/' + urllib.parse.quote(state['deviceId'], safe='')
    try:
        previous = client.request(path + '/state') or {}
        baseline = previous.get('updatedAt') or 0
        client.request(path + '/sync', b'{}')
    except (ValueError, urllib.error.HTTPError) as error:
        raise ValueError('Agent con ID dang ky cu nhung khong xac minh duoc tren may chu da chon. '
                         'Kiem tra tai khoan, quyen va thiet bi tren web. Chua tao token hoac xoa du lieu.') from error
    print('Agent con dang ky cu. Dang xac minh ket noi moi sau khi khoi phuc Device Owner...', flush=True)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        snapshot = client.request(path + '/state') or {}
        if (snapshot.get('updatedAt') or 0) > baseline and device.is_owner():
            print('Khoi phuc quan ly thanh cong: Device Owner hop le va server vua nhan check-in moi. '
                  'Giu nguyen thiet bi hien co; khong can token dang ky khac.', flush=True)
            return
        time.sleep(2)
    raise ValueError('Agent con ID dang ky cu nhung chua check-in duoc sau khi khoi phuc quyen quan ly. '
                     'Kiem tra mang va trang thai ket noi trong Agent. Neu can dang ky moi hoan toan, '
                     'bo quyen quan ly roi xac nhan Go cai dat tren Android truoc khi chay lai. '
                     'Tool khong tu xoa du lieu hoac tao token thua.')


def select_device(requested_serial):
    adb = os.environ.get('ADB') or shutil.which('adb') or str(Path(os.environ.get('ANDROID_HOME', str(Path.home() / 'Library/Android/sdk'))) / 'platform-tools/adb')
    output = subprocess.run([adb, 'devices'], capture_output=True, text=True, encoding="utf-8", errors="replace", check=True, timeout=30).stdout
    devices = [line.split()[0] for line in output.splitlines()[1:] if len(line.split()) >= 2 and line.split()[1] == 'device']
    if not devices:
        raise ValueError('Khong co thiet bi ADB da authorize. Bat USB debugging va xac nhan may tinh.')
    serial = requested_serial
    if serial is None:
        for number, value in enumerate(devices, 1):
            print(f'  {number}. {value}')
        choice = ask('Chon thiet bi', '1')
        if not choice.isdigit() or not 1 <= int(choice) <= len(devices):
            raise ValueError('Lua chon thiet bi khong hop le.')
        serial = devices[int(choice) - 1]
    if serial not in devices:
        raise ValueError('Thiet bi da chon chua san sang.')
    return Device(adb, serial)


def action_menu(arguments):
    actions = {'1': '--enroll', '2': '--diagnose-accounts',
               '3': '--manage-accounts', '4': '--permissions-only', '5': '--reenroll'}
    while True:
        print('\nMDMesh - Cong cu ADB\n'
              '  1. Cai APK moi nhat va enroll thiet bi\n'
              '  2. Kiem tra tai khoan Android va user/profile\n'
              '  3. Ho tro go tai khoan (thao tac tren dien thoai)\n'
              '  4. Cap va kiem tra quyen Agent, bat GPS\n'
              '  5. Dang ky lai thiet bi co ban ghi da mat tren server\n'
              '  0. Thoat')
        choice = ask('Chon chuc nang', '0')
        if choice == '0':
            return 0
        if choice not in actions:
            print('Lua chon khong hop le. Chon tu 0 den 5.')
            continue
        result = main([*arguments, actions[choice]])
        if result == 130:
            return result
        print('\nDa quay lai menu chinh.')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--serial')
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--enroll', action='store_true', help='Cai APK moi nhat va enroll truc tiep, bo qua menu')
    modes.add_argument('--reenroll', action='store_true', help='Dang ky lai Agent khi ban ghi cu khong con tren server')
    modes.add_argument('--diagnose-accounts', action='store_true', help='Chi doc tai khoan va user/profile Android; khong cai APK hoac enroll')
    modes.add_argument('--manage-accounts', action='store_true', help='Chon tai khoan, mo Cai dat de ban go va kiem tra lai; khong tu xoa tai khoan')
    modes.add_argument('--permissions-only', action='store_true', help='Cap Usage Access, Chuong bao/loi nhac, quyen vi tri va bat GPS; khong cai APK hoac enroll')
    parser.add_argument('--base-url')
    parser.add_argument('--env-file', type=Path, default=ROOT / '.env')
    arguments = sys.argv[1:] if argv is None else argv
    args = parser.parse_args(arguments)
    download_directory = None
    try:
        if not (args.enroll or args.reenroll or args.manage_accounts or args.diagnose_accounts or args.permissions_only):
            return action_menu(arguments)
        if args.manage_accounts:
            select_device(args.serial).assist_accounts()
            return 0
        if args.diagnose_accounts:
            print(select_device(args.serial).account_diagnostics())
            return 0
        if args.permissions_only:
            select_device(args.serial).grant_special_access()
            return 0
        settings = read_env(args.env_file) if args.env_file.is_file() else {}
        if not args.env_file.is_file() and args.env_file != ROOT / '.env':
            raise ValueError('Khong tim thay --env-file.')
        def setting(key, default=''):
            return os.environ.get(key, settings.get(key, default))
        base = validate_url(ask('URL MDMesh', args.base_url or setting('MDM_BASE_URL', 'https://mdm.hatbuinho.me')))
        device = select_device(args.serial)
        serial = device.serial
        username = setting('MDM_ADMIN_USERNAME') or ask('Tai khoan MDMesh', 'admin')
        password = setting('MDM_ADMIN_PASSWORD') or getpass.getpass(f'Mat khau MDMesh ({username}): ')
        print('Dang dang nhap va tim APK moi nhat da publish tren server...', flush=True)
        client = release.Client(base)
        login(client, username, password)
        password = None
        previous = None
        if args.reenroll:
            if not device.is_owner():
                raise ValueError('Dang ky lai can Agent dang giu quyen Device Owner.')
            open_agent(device)
            previous = device.enrollment_state()
            require_missing_registration(client, previous, base)
        published = newest_published(client)
        if previous and published['versionCode'] < MIN_REENROLL_VERSION_CODE:
            raise ValueError(f"Server moi co Agent {published.get('versionName', '')} "
                             f"(build {published['versionCode']}). Dang ky lai can build "
                             f'{MIN_REENROLL_VERSION_CODE} tro len. Chua cai APK hoac tao token.')
        print(f"APK server: {published.get('versionName', '')} (versionCode {published['versionCode']})"
              f"\nThiet bi: {serial}\nServer: {base}")
        prompt = 'Cai APK server va dang ky lai thiet bi nay?' if previous else 'Tai APK server, cai va enroll thiet bi nay?'
        if ask(prompt + ' (y/n)', 'n' if previous else 'y').lower() not in ('y', 'yes'):
            print('Da huy.'); return 0
        download_directory = tempfile.TemporaryDirectory(prefix='mdmesh-enroll-')
        print('Dang tai APK va kiem tra SHA256...', flush=True)
        apk = download_apk(published, Path(download_directory.name) / 'mdmesh-published.apk')
        print('Da tai APK, SHA256 hop le.', flush=True)
        print('Dang cai APK qua ADB (co the mat toi 180 giay). '
              'Mo khoa thiet bi va kiem tra thong bao cai dat/Play Protect neu dang cho...', flush=True)
        installed = device.run('install', '-r', str(apk))
        if 'Success' not in installed:
            raise ValueError('ADB chua xac nhan cai APK thanh cong.')
        print('Da cai APK thanh cong.', flush=True)
        restoring_owner = not device.is_owner()
        if previous and restoring_owner:
            raise ValueError('Agent khong con quyen Device Owner. Dung dang ky lai truoc khi tao token.')
        if restoring_owner:
            print('Dang thiet lap Device Owner...', flush=True)
            if not device.ensure_device_owner():
                print('Da dung enroll. APK da cai duoc giu lai; chua tiep tuc cap quyen hoac dang ky.')
                return 0
        if not device.is_owner():
            raise ValueError('Chua co Device Owner. Kiem tra tai khoan/owner cu. Script khong xoa du lieu.')
        device.grant_special_access()
        with device.enrollment_keyboard():
            open_agent(device)
            state = device.enrollment_state()
            if previous:
                if state != previous:
                    raise ValueError('Dang ky tren Agent da thay doi. Hay kiem tra lai truoc khi tiep tuc.')
                require_missing_registration(client, state, base)
                submit_reenrollment(device, client)
                state = wait_for_registration(device, client, base, previous_id=previous['deviceId'])
                set_default_device_name(device, client, base, device.phone_name(), state=state)
                wait_for_reenrollment_checkin(client, state)
                print('Dang ky lai thanh cong: server da nhan check-in voi ma thiet bi moi.', flush=True)
                return 0
            if state['kind'] == 'existing':
                if restoring_owner:
                    verify_existing_enrollment(device, client, state, base)
                else:
                    wait_for_registration(device, client, base)
                    print('Thiet bi da dang ky tren dung server va Device Owner hop le; khong can enroll lai.', flush=True)
                return 0
            name = device.phone_name()
            print(f'Ten device mac dinh: {name}', flush=True)
            # Inspection may have scrolled the form offscreen; restart at the top before filling.
            device.scroll(upward=True)
            device.fill('enrollment_server', base)
            # Verify the form is available BEFORE minting the token.
            print('Dang tim o Ma dang ky; chi cuon neu o chua hien thi...', flush=True)
            device.find(lambda n: n.get('resource-id') == PACKAGE + ':id/enrollment_token')
            print('Dang tao token moi...', flush=True)
            token = mint_token(client)
            print('Dang nhap va xac minh Ma dang ky...', flush=True)
            device.fill('enrollment_token', token)
            token = None
            print('Da xac minh Ma dang ky. Dang tim nut Dang ky thiet bi...', flush=True)
            button = device.find(lambda n: n.get('class') == 'android.widget.Button' and n.get('text') == '\u0110\u0103ng k\xfd thi\u1ebft b\u1ecb')
            device.tap(button)
            print('Da gui dang ky. Dang cho Agent xac nhan...', flush=True)
            state = wait_for_registration(device, client, base)
            print('Enroll thanh cong: ma thiet bi da luu trong Agent, server da co ban ghi va Device Owner hop le.', flush=True)
            set_default_device_name(device, client, base, name, state=state)
            print('Check-in la buoc rieng; xem trang thai ket noi trong Agent hoac tren web.', flush=True)
            return 0
    except (OSError, ValueError, subprocess.SubprocessError, ET.ParseError, urllib.error.URLError) as error:
        if isinstance(error, urllib.error.HTTPError):
            message = f'API tra HTTP {error.code}; kiem tra URL, tai khoan va quyen edit_devices.'
        elif isinstance(error, (subprocess.SubprocessError, urllib.error.URLError)):
            message = 'Khong ket noi duoc ADB/API; kiem tra thiet bi va server.'
        else:
            message = str(error)
        print(f'Loi: {message}', file=sys.stderr)
        return 1
    except (KeyboardInterrupt, EOFError):
        print('\nDa huy.', file=sys.stderr)
        return 130
    finally:
        if download_directory is not None:
            download_directory.cleanup()


if __name__ == '__main__':
    raise SystemExit(main())
