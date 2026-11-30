# Mobile notifications

Get alerts when an agent finishes, fails, or needs your approval or input.

## Direct iOS alerts

A paired host can send alerts directly through Apple Push Notification service (APNs). A LAN or
Tailscale connection works; you don't need an S2 Connect account or a relay. The host needs
[APNs setup](../operations/ios-push-notifications.md), and the iOS app must be signed for push.

In mobile **Settings → Notifications**, turn on **Direct iOS alerts** for the host you want.
Approval requests, input requests, completions, and failures are all enabled initially. You can
turn each one off separately. Alerts use generic text by default. Turn on **Show thread titles**
only if you're comfortable with titles appearing on the Lock Screen.

Tap an alert to open its conversation on the host that sent it. While you have that exact
conversation open on your phone, alerts for it are quiet. Alerts for other threads still appear.

If you turn off direct alerts while the host is unreachable, the phone sends the removal when it
can connect again. If you removed the environment from the phone, pair it again to let the phone
retry. To stop delivery immediately, revoke the phone's session under **Settings → Sharing &
access → Authorized clients** on the host.

## S2 Connect alerts and live updates

- For relay alerts, sign in to **S2 Connect** on the phone and the host, enable **Publish agent
  activity** in **Settings → Sharing & access** on the host, and enable **Relay alerts** (iOS) or
  **Device Notifications** (Android) on the phone. Android requires Android 7.0+ and Google Play
  services.
- On iOS, a host using direct alerts is excluded from relay alerts for that phone. Older relays
  pause relay alerts on that phone while direct alerts are enabled or their removal is pending.
  Live Activity and widget updates are separate and still use S2 Connect in supported builds.
- For live progress, enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+;
  check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android).
  Finished results stay visible for up to 15 minutes.
- For silent live updates on Android 8+, keep ongoing agent activity on and disable **Agent alerts**
  in Android system notification settings. Force-stopping the app pauses delivery until you reopen it.
- Add the **Agent Activity** widget to the iOS Home Screen or Lock Screen. It refreshes when you open
  the app and marks unfinished work stale after 10 minutes.
