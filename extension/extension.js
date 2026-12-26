import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickMenuToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

const COMMAND = '/usr/local/bin/wifi-hotspot';
const UNIT = 'wifi-hotspot.service';
const ICON = 'network-wireless-hotspot-symbolic';

const SYSTEMD = 'org.freedesktop.systemd1';
const SYSTEMD_PATH = '/org/freedesktop/systemd1';
const SYSTEMD_MANAGER = 'org.freedesktop.systemd1.Manager';
const PKEXEC_DISMISSED = 126;
const DEVICE_REFRESH_SECONDS = 3;

Gio._promisify(Gio.DBusConnection.prototype, 'call');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

// The switch shows whether the hotspot's systemd unit is really running, so it
// is right however the hotspot was started or stopped, including if it crashes.
// Its menu lists the connected and blocked devices.
const HotspotToggle = GObject.registerClass(
class HotspotToggle extends QuickMenuToggle {
    constructor() {
        super({title: 'Hotspot', subtitle: 'Off', iconName: ICON});

        this.menu.setHeader(ICON, 'Hotspot');
        this._devices = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._devices);
        this._connectedCount = 0;
        this._timerId = 0;

        this._cancellable = new Gio.Cancellable();
        this._bus = Gio.DBus.system;
        this._signalId = this._bus.signal_subscribe(
            SYSTEMD, SYSTEMD_MANAGER, null, SYSTEMD_PATH, null,
            Gio.DBusSignalFlags.NONE,
            (_bus, _sender, _path, _iface, _signal, params) => {
                if (params.recursiveUnpack().includes(UNIT))
                    this._refresh();
            });
        // systemd only sends those signals to clients that ask for them.
        this._call(SYSTEMD_PATH, SYSTEMD_MANAGER, 'Subscribe').catch(() => {});

        this.connect('clicked', () => this._switch());
        // Devices are only looked up while the panel menu is open to show them.
        this._panelMenu = Main.panel.statusArea.quickSettings.menu;
        this._panelMenu.connectObject('open-state-changed',
            () => this._watchDevices(), this);
        this.connect('destroy', () => {
            this._cancellable.cancel();
            this._stopWatching();
            this._bus.signal_unsubscribe(this._signalId);
        });
        this._refresh();
    }

    async _call(path, iface, method, params = null) {
        const reply = await this._bus.call(SYSTEMD, path, iface, method, params,
            null, Gio.DBusCallFlags.NONE, -1, this._cancellable);
        return reply.recursiveUnpack();
    }

    async _isRunning() {
        try {
            const [path] = await this._call(SYSTEMD_PATH, SYSTEMD_MANAGER,
                'GetUnit', new GLib.Variant('(s)', [UNIT]));
            const [state] = await this._call(path, 'org.freedesktop.DBus.Properties',
                'Get', new GLib.Variant('(ss)', [`${SYSTEMD}.Unit`, 'ActiveState']));
            return state === 'active';
        } catch (e) {
            // The unit only exists while the hotspot runs.
            const expected = Gio.DBusError.get_remote_error(e) === `${SYSTEMD}.NoSuchUnit`;
            if (!expected && !this._cancellable.is_cancelled())
                logError(e, 'Hotspot: could not read the status');
            return false;
        }
    }

    async _refresh() {
        const latest = this._latestRefresh = {};
        const running = await this._isRunning();
        // Ignore answers that a newer check has overtaken.
        if (this._cancellable.is_cancelled() || latest !== this._latestRefresh)
            return;
        this.checked = running;
        this._updateSubtitle();
        this._refreshDevices();
    }

    _updateSubtitle() {
        if (this._busy)
            return;
        const count = this._connectedCount;
        if (!this.checked)
            this.subtitle = 'Off';
        else if (count === 0)
            this.subtitle = 'On';
        else
            this.subtitle = count === 1 ? 'On, 1 device' : `On, ${count} devices`;
    }

    _watchDevices() {
        this._stopWatching();
        if (!this._panelMenu.isOpen)
            return;
        this._refreshDevices();
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            DEVICE_REFRESH_SECONDS, () => {
                this._refreshDevices();
                return GLib.SOURCE_CONTINUE;
            });
    }

    _stopWatching() {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        this._timerId = 0;
    }

    async _refreshDevices() {
        const latest = this._latestDevices = {};
        let output = '';
        try {
            const process = Gio.Subprocess.new([COMMAND, 'devices', '--raw'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            [output] = await process.communicate_utf8_async(null, null);
        } catch (e) {
            logError(e, 'Hotspot: could not list the devices');
        }
        if (this._cancellable.is_cancelled() || latest !== this._latestDevices)
            return;

        const devices = output.split('\n').filter(line => line).map(line => {
            const [state, mac, ip, name] = line.split('\t');
            return {state, mac, ip, name};
        });
        const connected = devices.filter(d => d.state === 'connected');
        this._connectedCount = connected.length;
        this._updateSubtitle();

        // Rebuilding would take the keyboard focus away, so only do it on changes.
        const shown = `${this.checked}\n${output}`;
        if (shown === this._shownDevices)
            return;
        this._shownDevices = shown;

        this._devices.removeAll();
        if (connected.length === 0) {
            this._devices.addMenuItem(new PopupMenu.PopupMenuItem(
                this.checked ? 'No devices connected' : 'The hotspot is off',
                {reactive: false, can_focus: false}));
        }
        connected.forEach(d => this._addDevice(d, 'Block', 'block'));

        const blocked = devices.filter(d => d.state === 'blocked');
        if (blocked.length > 0)
            this._devices.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Blocked'));
        blocked.forEach(d => this._addDevice(d, 'Unblock', 'unblock'));
    }

    _addDevice({mac, ip, name}, label, action) {
        const title = name === '-' ? 'Unknown device' : name;
        const item = new PopupMenu.PopupBaseMenuItem({
            activate: false, hover: false, can_focus: false,
        });
        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        text.add_child(new St.Label({text: title}));
        text.add_child(new St.Label({
            text: ip === '-' ? mac : `${ip}  ·  ${mac}`,
            style_class: 'device-subtitle',
        }));
        item.add_child(text);

        const button = new St.Button({
            label,
            style_class: 'button',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: `${label} ${title}`,
        });
        button.connect('clicked', async () => {
            Main.panel.closeQuickSettings();
            await this._run(action, mac);
            if (!this._cancellable.is_cancelled())
                this._refreshDevices();
        });
        item.add_child(button);
        this._devices.addMenuItem(item);
    }

    // Runs a wifi-hotspot command as root, after asking for the password.
    async _run(...args) {
        try {
            const process = Gio.Subprocess.new(['pkexec', COMMAND, ...args],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
            const [output] = await process.communicate_utf8_async(null, null);
            const failed = !process.get_successful();
            if (failed && process.get_exit_status() !== PKEXEC_DISMISSED)
                Main.notifyError('Hotspot', output.trim().split('\n')[0]);
        } catch (e) {
            Main.notifyError('Hotspot', e.message);
        }
    }

    async _switch() {
        if (this._busy)
            return;
        this._busy = true;
        const action = this.checked ? 'stop' : 'start';
        this.subtitle = this.checked ? 'Turning off…' : 'Turning on…';

        await this._run(action);

        this._busy = false;
        if (!this._cancellable.is_cancelled())
            this._refresh();
    }
});

const HotspotIndicator = GObject.registerClass(
class HotspotIndicator extends SystemIndicator {
    constructor() {
        super();

        const toggle = new HotspotToggle();
        this.quickSettingsItems.push(toggle);

        const icon = this._addIndicator();
        icon.iconName = ICON;
        toggle.bind_property('checked', icon, 'visible', GObject.BindingFlags.SYNC_CREATE);
    }

    destroy() {
        this.quickSettingsItems.forEach(item => item.destroy());
        super.destroy();
    }
});

export default class HotspotExtension extends Extension {
    enable() {
        this._indicator = new HotspotIndicator();
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
    }

    disable() {
        this._indicator.destroy();
        this._indicator = null;
    }
}
