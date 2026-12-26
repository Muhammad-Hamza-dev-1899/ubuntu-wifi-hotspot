# Ubuntu Wi-Fi Hotspot

Share your laptop's Wi-Fi as a hotspot **without disconnecting from Wi-Fi**.

Ubuntu's built-in hotspot turns your Wi-Fi connection off, so it can only share
internet from another source, such as a cable. This adds a **Hotspot** switch to
the Quick Settings menu that keeps you connected, and an icon in the top bar
that is visible whenever the hotspot is on.

It is one Bash script and a small GNOME extension, with no background service of
its own.

## Will it work on my laptop?

You need:

- Ubuntu with GNOME and NetworkManager (the default desktop); the panel switch
  needs GNOME 50
- a Wi-Fi card that can be a client and an access point at the same time

The script can check without changing anything:

```bash
git clone https://github.com/Muhammad-Hamza-dev-1899/ubuntu-wifi-hotspot.git
cd ubuntu-wifi-hotspot
./wifi-hotspot.sh check
```

If the last line says `hotspot is possible`, carry on.

**Tested on:** Ubuntu 26.04 with an Intel AX211 card, on a 5 GHz network. It has
not been tested on anything else yet, so reports are welcome, whether it worked
or not.

## Install

```bash
sudo ./wifi-hotspot.sh install "My Hotspot"
```

It asks you to choose a hotspot password, and installs `hostapd` from Ubuntu's
repositories if you don't have it. Then log out and back in, so GNOME loads the
panel switch.

## Use

Open the menu at the top right of the screen, click **Hotspot** and enter your
laptop password. The switch lights up and says **On**, and a hotspot icon stays
in the top bar until the hotspot is off. If it could not start, a notification
says why.

The switch shows whether the hotspot is really running, however it was started,
so it also goes off if the hotspot crashes. The hotspot stays on until you turn
it off or restart the laptop.

### See who is connected

Click the arrow on the **Hotspot** switch. It lists each connected device with
its name, IP address and hardware address. **Block** disconnects a device and
keeps it out, also after a restart; **Unblock** lets it back in. Both ask for
your laptop password.

Phones can change their hardware address, so a determined guest can get around a
block. To lock everyone out for certain, change the hotspot password with the
command below, then turn the hotspot off and on.

### Other ways

There is also a **Hotspot** icon in your apps that turns it on and off.

| To do this | Run |
|---|---|
| Change the name or password | `sudo wifi-hotspot install "New Name"` |
| Turn it on or off from a terminal | `sudo wifi-hotspot start` / `sudo wifi-hotspot stop` |
| See connected and blocked devices | `wifi-hotspot devices` |
| Block or unblock a device | `sudo wifi-hotspot block ADDRESS` / `sudo wifi-hotspot unblock ADDRESS` |
| Add only the panel switch (from this folder) | `./wifi-hotspot.sh panel` |
| Remove everything except `hostapd` | `sudo wifi-hotspot uninstall` |

## Limits

- **Some channels are not allowed.** The hotspot has to use the same channel as
  your Wi-Fi. Hotspots are not allowed on 6 GHz or on some 5 GHz channels. The
  script tells you when this happens; joining a 2.4 GHz network usually helps.
- **Turn it off before changing networks.** While it is on, the card is tied to
  the current channel. This also means it may drop if you move between access
  points on a large network.
- **It is slower than your Wi-Fi,** because one radio does both jobs.
- **IPv4 and WPA2 only.**
- **The password is stored as plain text** in `/etc/wifi-hotspot.conf`, which
  only root can read.
- **Ask before sharing a network that isn't yours.** On a work or university
  network, what your guests do may be tied to your account.

## If it does not start

Read the reason from the access point program:

```bash
journalctl -u wifi-hotspot -n 30
```

Please include that and the output of `wifi-hotspot check` when you open an
issue. Remove network names and device addresses first.

## How it works

A Wi-Fi interface is either a client or an access point. Ubuntu's hotspot
switches your only interface from one to the other, which is why Wi-Fi drops.
Many cards can do both at once, though, through a second virtual interface.
`iw list` shows this under `valid interface combinations`:

```
#{ managed } <= 1, #{ AP, P2P-client, P2P-GO } <= 1, ... #channels <= 1
```

That reads: one client plus one access point, on a single channel. So the script:

1. finds the channel your Wi-Fi is using and checks that a hotspot may use it
2. creates a virtual access point interface, `ap0`
3. runs `hostapd` on `ap0`, plugged into a bridge called `hotspot0`
4. has NetworkManager share your internet with that bridge (addresses, DNS, NAT)

The panel switch asks systemd whether `hostapd` is running, and listens for
changes instead of checking repeatedly. The device list comes from the Wi-Fi
driver, with names and IP addresses from NetworkManager's log entries, so
reading it needs an administrator account but no password. It is refreshed only
while the menu is open.

### Why not let NetworkManager run `ap0` too?

That was the first version, and it failed with:

```
wpa_supplicant: Could not set interface ap0 flags (UP): Device or resource busy
```

NetworkManager [resets a new Wi-Fi interface to client mode](https://bugzilla.gnome.org/show_bug.cgi?id=751269)
before using it. The card allows only one client (`managed <= 1`) and the real
Wi-Fi connection is already it, so the kernel refuses to bring `ap0` up.

The fix is to tell NetworkManager to ignore `ap0`, with a temporary udev rule
that exists before the interface does, and to run `hostapd` on it instead.
NetworkManager still does the sharing, because it only sees an ordinary bridge.

## Alternatives

[linux-wifi-hotspot](https://github.com/lakinduakash/linux-wifi-hotspot) is an
established project that can also share Wi-Fi over the same card. It has a full
window, QR codes and many more options. Use this one if you want something small
that you can read in a few minutes.

## License

Licensed under the [MIT License](LICENSE).
