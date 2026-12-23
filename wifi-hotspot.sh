#!/usr/bin/env bash
# Share this laptop's internet over Wi-Fi while staying connected to Wi-Fi.
#
# Ubuntu's built-in hotspot switches the Wi-Fi interface from client to access
# point, which drops the Wi-Fi connection. This script adds a second, virtual
# interface (ap0) on the same radio instead. The radio can only do both on one
# channel, so the hotspot always uses the channel the client is already on.
#
#   sudo ./wifi-hotspot.sh install [NAME]   add the app icon and panel switch (once)
#   sudo ./wifi-hotspot.sh uninstall        remove it again
#
# Panel switch only, without sudo:
#   ./wifi-hotspot.sh panel
#
# From a terminal:
#   ./wifi-hotspot.sh check                 can this laptop do it right now?
#   sudo ./wifi-hotspot.sh start [NAME]
#   sudo ./wifi-hotspot.sh stop
#
# hostapd runs the access point, in the background as a systemd unit, and
# NetworkManager hands out addresses and shares the internet through a bridge
# that ap0 is plugged into. NetworkManager must not manage ap0 itself: it resets
# new Wi-Fi interfaces to client mode, and Intel cards allow only one client.
#
# It all lasts until the hotspot is turned off or the laptop reboots.
set -Eeuo pipefail   # so no early `exit` in awk below: it would SIGPIPE the writer

AP_IF=ap0
BRIDGE=hotspot0
UNIT=wifi-hotspot.service
PROFILE=wifi-hotspot
PROFILE_FILE=/run/NetworkManager/system-connections/$PROFILE.nmconnection
HOSTAPD_CONF=/run/wifi-hotspot.conf
UDEV_RULE=/run/udev/rules.d/90-wifi-hotspot.rules

# Created by "install", removed by "uninstall".
INSTALLED=/usr/local/bin/wifi-hotspot
CONF=/etc/wifi-hotspot.conf     # line 1: name, line 2: password (root-only)
LAUNCHER=/usr/local/share/applications/wifi-hotspot.desktop
EXTENSION=one-click-hotspot@local    # GNOME extension, in the user's home folder

die() { echo "Error: $*" >&2; exit 1; }

need_root() { [[ $EUID -eq 0 ]] || die "run this with sudo: sudo $0 $1"; }

# Sets WIFI_IF, PHY, FREQ, CHANNEL, HW_MODE and UPSTREAM.
detect() {
    local tool
    for tool in iw nmcli; do
        command -v "$tool" >/dev/null || die "'$tool' is not installed"
    done

    WIFI_IF=$(iw dev | awk '$1=="Interface"{i=$2} $1=="type" && $2=="managed" && !n++{print i}')
    [[ -n $WIFI_IF ]] || die "no Wi-Fi interface found"
    PHY=phy$(iw dev "$WIFI_IF" info | awk '$1=="wiphy"{print $2}')

    FREQ=$(iw dev "$WIFI_IF" link | awk '$1=="freq:"{print int($2)}')
    if [[ -z $FREQ ]]; then
        FREQ=2437   # Wi-Fi client idle (e.g. on Ethernet): channel 6 suits every phone
    fi
    CHANNEL=$(iw phy "$PHY" channels | awk -v f="$FREQ" '$2==f && !n++{gsub(/[][]/,"",$4); print $4}')
    [[ -n $CHANNEL ]] || die "could not work out the channel for $FREQ MHz"
    if (( FREQ < 3000 )); then HW_MODE=g; else HW_MODE=a; fi

    UPSTREAM=$(ip route show default | awk '{for(i=1;i<NF;i++) if($i=="dev" && !n++) print $(i+1)}')
}

# Prints a reason and fails if the hotspot cannot run at the moment.
usable() {
    local info modes flags
    info=$(iw phy "$PHY" info)

    modes=$(awk '/Supported interface modes:/{on=1; next} on && $1!="*"{exit} on{print $2}' <<<"$info")
    grep -qx AP <<<"$modes" || { echo "this Wi-Fi card has no access point mode"; return 1; }

    awk '/valid interface combinations:/{on=1}
         on && /#\{.*managed/ && /[ ,]AP[ ,]/{found=1}
         END{exit !found}' <<<"$info" ||
        { echo "this Wi-Fi card cannot be a client and an access point together"; return 1; }

    if (( FREQ > 5900 )); then
        echo "you are on 6 GHz Wi-Fi, where hotspots are not allowed; join a 2.4 or 5 GHz network"
        return 1
    fi
    flags=$(awk -v f="$FREQ" '$1=="*" && int($2)==f && $3=="MHz"{print}' <<<"$info")
    case $flags in
        *radar*|*"no IR"*|*disabled*)
            echo "channel $CHANNEL ($FREQ MHz) does not allow hotspots; join a 2.4 GHz network, or use Ethernet with Wi-Fi disconnected"
            return 1 ;;
    esac
}

cmd_check() {
    detect
    local reason
    echo "Wi-Fi interface : $WIFI_IF ($PHY)"
    echo "Hotspot channel : $CHANNEL ($FREQ MHz)"
    echo "Internet via    : ${UPSTREAM:-none}"
    if reason=$(usable); then
        echo "Result          : hotspot is possible"
    else
        echo "Result          : not possible: $reason"
        return 1
    fi
    [[ -n $UPSTREAM ]] || echo "Note: you have no internet connection to share right now"
}

cleanup() {
    systemctl stop "$UNIT" 2>/dev/null || true
    nmcli connection delete "$PROFILE" >/dev/null 2>&1 || true
    iw dev "$AP_IF" del 2>/dev/null || true
    ip link del "$BRIDGE" 2>/dev/null || true
    rm -f "$PROFILE_FILE" "$HOSTAPD_CONF" "$UDEV_RULE"
    udevadm control --reload 2>/dev/null || true
}

# Sets SSID and PASS from the saved settings.
load_settings() { { IFS= read -r SSID; IFS= read -r PASS; } <"$CONF"; }

# Sets SSID and PASS from the given name and a password prompt.
ask_settings() {
    SSID=${1:-Laptop-Hotspot}
    [[ $SSID =~ ^[A-Za-z0-9._\'-]([A-Za-z0-9\ ._\'-]{0,30}[A-Za-z0-9._\'-])?$ ]] ||
        die "the name may use letters, digits, spaces and . _ - ' (32 characters at most)"

    local old='' hint='generate one'
    if [[ -f $CONF ]]; then
        old=$(sed -n 2p "$CONF")
        hint='keep the current one'
    fi
    read -rsp "Hotspot password (8-63 characters, Enter to $hint): " PASS
    echo
    PASS=${PASS:-$old}
    if [[ -z $PASS ]]; then
        PASS=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
        echo "Generated password: $PASS"
    fi
    [[ $PASS =~ ^[[:graph:]]{8,63}$ && $PASS != *\\* ]] ||
        die "the password must be 8-63 characters with no spaces or backslashes"
}

cmd_start() {
    need_root start
    local reason
    command -v hostapd >/dev/null || die "hostapd is missing; run this script's install command again"
    detect
    reason=$(usable) || die "$reason"
    [[ -n $UPSTREAM ]] || die "no internet connection to share"
    if [[ -z ${1:-} && -f $CONF ]]; then load_settings; else ask_settings "${1:-}"; fi
    bring_up
    echo "Turn it off with: sudo $0 stop"
}

# Creates ap0 and starts the hotspot, using what detect and *_settings set.
bring_up() {
    local mac
    cleanup
    trap 'cleanup; echo "Hotspot failed to start." >&2' ERR

    # Keep NetworkManager off ap0 from the moment it appears.
    mkdir -p "${UDEV_RULE%/*}" "${PROFILE_FILE%/*}"
    echo "SUBSYSTEM==\"net\", KERNEL==\"$AP_IF\", ENV{NM_UNMANAGED}=\"1\"" >"$UDEV_RULE"
    udevadm control --reload

    # The access point needs its own address: same as the client's, but with
    # the "locally administered" bit flipped.
    mac=$(cat "/sys/class/net/$WIFI_IF/address")
    mac=$(printf '%02x:%s' $(( 0x${mac%%:*} ^ 0x02 )) "${mac#*:}")
    iw dev "$WIFI_IF" interface add "$AP_IF" type __ap addr "$mac"
    udevadm settle --timeout=5

    ( umask 077
      cat >"$PROFILE_FILE" <<EOF
[connection]
id=$PROFILE
type=bridge
interface-name=$BRIDGE
autoconnect=false

[bridge]
stp=false

[ipv4]
method=shared

[ipv6]
method=disabled
EOF
      cat >"$HOSTAPD_CONF" <<EOF
interface=$AP_IF
bridge=$BRIDGE
driver=nl80211
ssid=$SSID
hw_mode=$HW_MODE
channel=$CHANNEL
ieee80211n=1
wmm_enabled=1
auth_algs=1
wpa=2
wpa_key_mgmt=WPA-PSK
rsn_pairwise=CCMP
wpa_passphrase=$PASS
EOF
    )
    nmcli connection load "$PROFILE_FILE"
    nmcli --wait 20 connection up "$PROFILE" >/dev/null
    systemd-run --quiet --collect --unit="$UNIT" --description="Wi-Fi hotspot" \
        "$(command -v hostapd)" "$HOSTAPD_CONF"
    if ! broadcasting; then
        cleanup
        die "the Wi-Fi card refused to start the hotspot; details: journalctl -u $UNIT"
    fi

    trap - ERR
    echo "Hotspot '$SSID' is on (channel $CHANNEL), sharing internet from $UPSTREAM."
}

# Waits until hostapd is up and stays up; ap0 has a channel only once it is.
broadcasting() {
    local i
    for i in {1..20}; do
        sleep 0.5
        systemctl is-active --quiet "$UNIT" || return 1
        if [[ $(iw dev "$AP_IF" info 2>/dev/null) == *channel* ]]; then return 0; fi
    done
    return 1
}

cmd_stop() {
    need_root stop
    cleanup
    echo "Hotspot is off."
}

# What the app icon runs, as the normal user: flips the hotspot on or off,
# asking for the password in a window and reporting in a notification.
cmd_toggle() {
    local action=start out code=0
    systemctl is-active --quiet "$UNIT" && action=stop
    out=$(pkexec "$INSTALLED" "$action" 2>&1) || code=$?
    [[ $code -ne 126 ]] || return 0     # password window was closed
    notify-send -a Hotspot -i network-wireless-hotspot-symbolic Hotspot "${out%%$'\n'*}"
    return "$code"
}

extension_dir() { echo "${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$EXTENSION"; }

# Adds the Quick Settings switch and top bar icon for the current user.
cmd_panel() {
    [[ $EUID -ne 0 ]] || die "run this one without sudo"
    local source dest enabled
    source=$(dirname "$(readlink -f "$0")")/extension
    [[ -d $source ]] || die "run this from the downloaded project folder"
    dest=$(extension_dir)
    mkdir -p "$dest"
    install -m 644 "$source"/metadata.json "$source"/extension.js "$dest"

    # "gnome-extensions enable" rejects extensions GNOME has not loaded yet.
    enabled=$(gsettings get org.gnome.shell enabled-extensions)
    case $enabled in
        *"'$EXTENSION'"*) ;;
        *"[]") gsettings set org.gnome.shell enabled-extensions "['$EXTENSION']" ;;
        *) gsettings set org.gnome.shell enabled-extensions "${enabled%]}, '$EXTENSION']" ;;
    esac
    echo "The panel switch is installed. Log out and back in to see it."
}

cmd_panel_remove() {
    [[ $EUID -ne 0 ]] || die "run this one without sudo"
    gnome-extensions disable "$EXTENSION" 2>/dev/null || true
    rm -rf "$(extension_dir)"
}

# Runs one of this script's commands as the user who called sudo.
as_user() {
    sudo -u "$SUDO_USER" -H env \
        DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$(id -u "$SUDO_USER")/bus" "$0" "$@"
}

cmd_install() {
    need_root install
    # Reinstalling without a name keeps the saved name and password.
    if [[ -z ${1:-} && -f $CONF ]]; then load_settings; else ask_settings "${1:-}"; fi
    command -v hostapd >/dev/null || apt-get install -y hostapd ||
        die "could not install hostapd; try: sudo apt update, then install again"

    # Root runs this copy, so it must not be the user-writable original.
    [[ $0 -ef $INSTALLED ]] || install -m 755 "$0" "$INSTALLED"
    ( umask 077; printf '%s\n' "$SSID" "$PASS" >"$CONF" )
    mkdir -p "${LAUNCHER%/*}"
    cat >"$LAUNCHER" <<EOF
[Desktop Entry]
Type=Application
Name=Hotspot
Comment=Turn the Wi-Fi hotspot on or off
Exec=$INSTALLED toggle
Icon=network-wireless-hotspot-symbolic
Categories=Network;
Keywords=wifi;share;internet;
EOF
    chmod 644 "$LAUNCHER"
    echo "Done. Open your apps and click \"Hotspot\" to turn it on, and again to turn it off."
    if [[ -n ${SUDO_USER:-} && -d $(dirname "$(readlink -f "$0")")/extension ]]; then as_user panel; fi
}

cmd_uninstall() {
    need_root uninstall
    cleanup
    if [[ -n ${SUDO_USER:-} ]]; then as_user panel-remove || true; fi
    rm -f "$LAUNCHER" "$CONF" "$INSTALLED"
    echo "The Hotspot icon is removed, and the hotspot is off."
}

case ${1:-} in
    check)     cmd_check ;;
    start)     cmd_start "${2:-}" ;;
    stop)      cmd_stop ;;
    toggle)    cmd_toggle ;;
    install)   cmd_install "${2:-}" ;;
    uninstall) cmd_uninstall ;;
    panel)     cmd_panel ;;
    panel-remove) cmd_panel_remove ;;
    *) echo "Usage: $0 install [NAME] | uninstall | panel | check | start [NAME] | stop" >&2; exit 2 ;;
esac
