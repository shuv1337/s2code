# Set up direct iOS push on a host

Direct iOS push is opt-in per phone and host. The host sends alerts to Apple Push Notification
service (APNs) using a key from the Apple Developer team that signs the app. The host must be able
to reach Apple's production and sandbox APNs gateways over HTTPS. No S2 Connect account, relay, or
inbound public route is required.

## Configure the host

1. Enable Push Notifications for the app's identifier in Apple Developer and sign the app with
   a matching push entitlement. Personal-team and upstream app identifiers are not supported.
2. Create an APNs signing key authorized for the app's topic and APNs environment. Store the `.p8`
   key outside the checkout, readable only by the account running the host. Configure the following
   in the environment of the **host server process**, then restart it:

   | Variable                   | Value                                              |
   | -------------------------- | -------------------------------------------------- |
   | `S2CODE_IOS_APNS_KEY_PATH` | Absolute path to the Apple APNs `.p8` file         |
   | `S2CODE_IOS_APNS_KEY_ID`   | 10-character Apple key ID                          |
   | `S2CODE_IOS_APNS_TEAM_ID`  | 10-character Apple Developer team ID               |
   | `S2CODE_IOS_APNS_TOPICS`   | Comma-separated allowlist of signed app bundle IDs |

   Use the app's bundle ID as the topic, not an ActivityKit topic. Development-signed builds use
   sandbox APNs; TestFlight and App Store builds use production APNs. The phone supplies that
   identity from its signed app. Keep keys and device tokens out of Git and diagnostic output.

3. Pair the iPhone to the host using a normal authorized device session. Open mobile **Settings →
   Notifications** and enable **Direct iOS alerts** for that host. Grant iOS notification permission.

## Verify

1. The host should advertise `capabilities.iosPushClaimsV1: true` in the environment descriptor. If not,
   check that the server process received all four settings, can read the P-256 key, and has no
   invalid or upstream topics in the allowlist. A push-capable build and a normal paired session
   are required; reusable development credentials cannot register for push.
2. On a physical iPhone, background the app and finish a run, fail a run, or prompt for approval or
   input on that host. Confirm a generic alert arrives and its tap opens the correct thread. Enable
   **Show thread titles** and check that the next alert includes the title; return to generic mode
   if desired. Verify an alert from a second host with the same thread ID is still shown while the
   first host's thread is open.
3. With S2 Connect also active, check that you receive one alert for the direct host and that
   Live Activities still update on builds that support ActivityKit push. The host confirms direct
   delivery eligibility per event. A current relay sends an alert when the host did not confirm
   eligibility; older relays can send a second alert. If APNs fails after the host confirms
   eligibility, the host retries transient errors but the relay does not send a backup for that event.
4. Turn direct alerts off and trigger another event. Repeat while the phone cannot reach the host;
   Settings should show removal pending until the same session reconnects. Removing an
   environment offline can discard its credential. In that case, revoke the original session on
   the host under **Sharing & access → Authorized clients**, then clear the notice on the phone.
   A host still accepts authenticated removal after its APNs configuration is turned off.

If the host advertises the capability but delivery fails, confirm that the key's team, topic, and
APNs environment match the installed app. If the phone says the host rejected direct alerts, check
the topic allowlist and the device's session permissions before retrying. If the phone was paired
again, revoke its older session in **Sharing & access → Authorized clients**, then retry. A rejected first
registration leaves relay alerts available for linked hosts. Use the host's APNs status and reason for diagnosis
without copying the private key or device token into logs.
