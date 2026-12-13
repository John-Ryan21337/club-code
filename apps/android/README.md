# Club Code for Android

The Android pilot pairs with one Club Code server. It opens the server's mobile WebUI in the app.

## Pair the phone

1. Open **Settings → WebUI** on the Club Code host.
2. In **Authorized clients**, create a pairing link. Use a label that identifies the phone.
3. Copy the HTTPS pairing link for the address the phone can reach.
4. Paste the link into **Pairing link** on the phone.
5. Select **Pair**.
6. Check the server address in the confirmation dialog.
7. Select **Pair** again.

Use a Club Code server that permits network access and offers one-time client pairing. The phone must reach the HTTPS address through your network. The certificate must match that address and chain to an Android system trust anchor. The default self-signed HTTPS listener will fail this check. Use an HTTPS endpoint with a trusted certificate. A reverse proxy must serve the Club WebUI, authentication API, and WebSocket on the same origin.

The app accepts the standard `/pair#token=…` link and the `/pair?token=…` form. Create a new pairing link if the token expires or the server rejects it.

## Use the remote controls

Use the mobile WebUI to view Club Code and use the controls your session permits. Select **Remote pilot** to open the WebRTC pilot on a Club Code build that includes it. Follow the WebUI instructions to exchange and verify the offer and answer. The pilot connects directly by default. If the devices cannot reach each other, select TURN over TLS on both devices and supply temporary credentials for a trusted relay. See [Remote pilot](../../docs/runtime-usage-and-remote-pilot.md#connect-a-phone-or-a-second-browser) for the verification steps and limits of sharing.

- Select **Disconnect** to close the active WebUI and keep the saved session.
- Select **Reconnect** to check the saved session with the host and reopen the WebUI.
- From the disconnected screen, select **Forget server** to remove the saved session, cookies, and web data from the phone.
- To end access on the server, find the phone in **Settings → WebUI → Authorized clients** on the host. Select **Revoke**. The phone requires a new pairing link on the next reconnect.

## Build

Use JDK 17, an Android SDK with platform 36, and the Android SDK Build Tools required by Android Gradle Plugin 8.13.1. Use an SDK installation with the applicable licenses already accepted. Android 9 or newer is required to run the app.

From this directory, run:

```sh
./gradlew :app:testDebugUnitTest :app:lintDebug :app:assembleDebug
```

On Windows, use `gradlew.bat` with the same tasks. The debug APK is at `app/build/outputs/apk/debug/app-debug.apk`. Install it on an authorized Android test device.

## Verify on a device

1. Pair with a test host that presents a trusted certificate. Confirm the mobile WebUI opens.
2. Disconnect. Force-stop the app. Open it again. Confirm Reconnect restores the session.
3. Disconnect. Revoke the phone from the host. Confirm Reconnect asks for a new pairing link.
4. Pair again and select Disconnect. Select Forget server. Restart the app. Confirm it asks for a pairing link.
5. Try a pairing link with an invalid certificate or a server that redirects the authentication API. Confirm pairing stops.
6. On a build with the WebRTC pilot, open **Remote pilot** and verify the offer and answer on both devices. Confirm **Disconnect** closes the pilot view.
7. On Android 9 or 10, open the app. Confirm the system bars leave the main controls accessible.

The unit tests cover link validation, exact-origin request construction, TLS/redirect failures, client session validation, and stale activity callbacks. The device check covers Android WebView, cookie persistence, and WebRTC behavior.

The app sends the one-time token in an HTTPS POST body. It keeps the issued client session in its separate Android WebView cookie store. The app gives WebUI JavaScript no native bridge. Android WebView blocks mixed content, third-party cookies, and accessible local files. App-level navigation and initial resource checks allow the paired HTTPS origin. Serve the WebUI and its resources from that trusted origin. Reserve the paired HTTPS hostname for trusted services because HTTPS cookies use the hostname as their scope.
