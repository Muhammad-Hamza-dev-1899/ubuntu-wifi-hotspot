import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {QuickToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

const COMMAND = '/usr/local/bin/wifi-hotspot';
const UNIT = 'wifi-hotspot.service';
const ICON = 'network-wireless-hotspot-symbolic';

const SYSTEMD = 'org.freedesktop.systemd1';
const SYSTEMD_PATH = '/org/freedesktop/systemd1';
const SYSTEMD_MANAGER = 'org.freedesktop.systemd1.Manager';
const PKEXEC_DISMISSED = 126;

Gio._promisify(Gio.DBusConnection.prototype, 'call');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

// The switch shows whether the hotspot's systemd unit is really running, so it
// is right however the hotspot was started or stopped, including if it crashes.
const HotspotToggle = GObject.registerClass(
class HotspotToggle extends QuickToggle {
    constructor() {
        super({title: 'Hotspot', subtitle: 'Off', iconName: ICON});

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
        this.connect('destroy', () => {
            this._cancellable.cancel();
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
        if (!this._busy)
            this.subtitle = running ? 'On' : 'Off';
    }

    async _switch() {
        if (this._busy)
            return;
        this._busy = true;
        const action = this.checked ? 'stop' : 'start';
        this.subtitle = this.checked ? 'Turning off…' : 'Turning on…';

        try {
            const process = Gio.Subprocess.new(['pkexec', COMMAND, action],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
            const [output] = await process.communicate_utf8_async(null, null);
            const failed = !process.get_successful();
            if (failed && process.get_exit_status() !== PKEXEC_DISMISSED)
                Main.notifyError('Hotspot', output.trim().split('\n')[0]);
        } catch (e) {
            Main.notifyError('Hotspot', e.message);
        }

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
