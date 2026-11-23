# InterpAI React Native SDK

Add Intravo live interpreted audio, meeting languages, and captions to an existing React Native
app. The SDK owns the complete listener transport ladder, so an app does not have to recreate the
behavior used by Intravo's hosted listener.

## What it includes

- meeting validation and the exact languages available for that meeting;
- receive-only WebRTC audio with server-issued STUN and TURN credentials;
- TURN/TCP/TLS support on port 443 when supplied by the Intravo server;
- low-bandwidth Opus backup audio over WebSocket or SSE, decoded natively on iOS and Android;
- durable HTTPS PCM when WebSocket, SSE, or Opus decoding is unavailable;
- native HTTPS PCM playback when WebRTC is unavailable on a restricted network;
- captions with cross-transport cursor handoff and final-caption deduplication;
- independent audio and caption languages;
- opt-in background/locked playback and lock-screen captions;
- bounded retry, language switching, mute, volume, and explicit server cleanup;
- no microphone capture, camera capture, or `RTCView`.

The socket normally carries compact Opus audio. The SDK wraps the server's packet stream in-memory
for the native Opus decoder already included by `react-native-audio-api`; no optional decoder or
microphone permission is required. Three consecutive decoder failures park Opus for that session
and move the listener to the matching HTTPS PCM segments.

## Install from GitHub

Until the first npm release is published:

```bash
npm install github:Intravo/interpai-react-native#v0.3.0 \
  react-native-webrtc@^124.0.8 \
  react-native-audio-api@^0.13.6
cd ios && pod install && cd ..
```

This package contains native dependencies. Use a React Native native build or an Expo development
build; Expo Go cannot load it.

## Managed component

```tsx
import { InterpAiPlayer } from '@intravo/interpai-react-native';

export function MeetingAudio() {
  return (
    <InterpAiPlayer
      apiBaseUrl="https://YOUR_INTRAVO_HOST"
      accessCode="MRK-4820"
      language="es"
      showCaptions={true}
      playInBackground={true}
      showCaptionsOnLockScreen={true}
      onTransportChange={({ audio, captions }) => {
        console.log({ audio, captions });
      }}
    />
  );
}
```

`showCaptions={true}` renders caption rows and keeps them current across WebSocket, SSE, and poll
handoffs. Setting it to `false` hides and suppresses caption callbacks; it does not disable the event
transport because that same transport discovers restricted-network audio segments.

`playInBackground={true}` keeps interpretation audio active while the app is backgrounded or the
phone is locked. `lockScreenControls={true}` adds play/pause to that lock-screen card and Android
notification. Pausing silences the stream but keeps the connection, so resuming is instant and
picks up at the live point; nothing is buffered while paused. The hook exposes `paused`, `pause()`
and `resume()`, and the client reports every change through `onPausedChange`, including a pause
made from the lock screen. `showCaptionsOnLockScreen={true}` publishes partial and final captions through iOS
Now Playing and Android's media notification; it implicitly keeps the background media session
active. Both background options default to `false` because captions may contain sensitive content.

## Enable background playback in the host app

Background execution is a build-time capability. For Expo prebuild/development builds, enable the
SDK's included config plugin:

```json
{
  "expo": {
    "plugins": ["@intravo/interpai-react-native"]
  }
}
```

The plugin adds iOS's `audio` background mode and Android's media-playback foreground service with
`FOREGROUND_SERVICE` and `FOREGROUND_SERVICE_MEDIA_PLAYBACK`. It never adds microphone permission.

For a bare React Native app, make the equivalent native changes:

```xml
<!-- ios/YourApp/Info.plist -->
<key>UIBackgroundModes</key>
<array><string>audio</string></array>
```

```xml
<!-- android/app/src/main/AndroidManifest.xml -->
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK" />

<application ...>
  <service
    android:name="com.swmansion.audioapi.system.CentralizedForegroundService"
    android:foregroundServiceType="mediaPlayback"
    android:stopWithTask="true" />
</application>
```

Rebuild the native app after changing either configuration. A JavaScript reload is not enough.

### iOS audio session

The host app must give libwebrtc a playback-only audio session before it connects: set
`RTCAudioSessionConfiguration.setWebRTC(...)` to category `.playback` and mode `.spokenAudio` from
native code. libwebrtc defaults to `.playAndRecord` / `.voiceChat` and applies it when its audio unit
starts, even for a receive-only connection. That is a recording category, and iOS terminates an app
that opens the microphone route without `NSMicrophoneUsageDescription`. This SDK does not change the
session itself. In MSD One the `interpretation-audio-session` module in phoneAppReact does this.

While a PCM fallback context is open, the SDK keeps a silent oscillator running through a zero gain so
iOS does not suspend a locked app between segments. It plays nothing audible.

## Tests

`npm test` compiles the sources and `test/` with `tsconfig.test.json` and runs them with `node:test`
(Node 22.3 or later; it uses `--experimental-test-module-mocks`). The native modules are replaced with
fakes, so no device is needed.

## Hook for a custom interface

```tsx
import { useInterpAi } from '@intravo/interpai-react-native';

const player = useInterpAi({
  apiBaseUrl: 'https://YOUR_INTRAVO_HOST',
  showCaptions: true,
  playInBackground: true,
  showCaptionsOnLockScreen: true,
});

const languages = await player.getAvailableLanguages(accessCode);
// This is the authoritative list for this meeting.

await player.connect(accessCode, languages[0].code);
```

The hook exposes `getMeeting`, `getAvailableLanguages`, `languages`, `captions`, `state`,
`transport`, `paused`, `pause`, `resume`, `setMuted`, `setVolume`, `wake`, and `disconnect`. Call `wake()` when the app receives
a network-recovery signal or returns to the foreground.

## Headless client

```ts
import { InterpAiClient } from '@intravo/interpai-react-native';

const client = new InterpAiClient({
  apiBaseUrl: 'https://YOUR_INTRAVO_HOST',
  showCaptions: true,
  playInBackground: true,
  showCaptionsOnLockScreen: true,
  onCaption: caption => renderCaption(caption),
  onTransportChange: transport => updateDiagnostics(transport),
});

const languages = await client.getAvailableLanguages(accessCode);
await client.connect({
  accessCode,
  language: languages[0].code,
  captionLanguage: languages[0].code,
});
```

## Restricted-network behavior

Audio and captions recover independently:

```text
Audio:    WebRTC (direct or TURN/TCP/TLS 443)
            -> WebSocket Opus
            -> SSE Opus
            -> socket PCM compatibility frames
            -> HTTPS PCM segments

Captions: WebSocket
            -> Server-Sent Events
            -> HTTPS event poll
```

The HTTPS event poll is the durable floor. It discovers PCM segments and continues to work when a
venue blocks UDP, WebRTC, WebSockets, or long-lived event streams but permits ordinary HTTPS.

## Production gates

- Ask Intravo Corp to allowlist the app's production API origin where applicable.
- Never log access codes, SDP, TURN credentials, caption tickets, or listener session IDs.
- Configure Android audio as media/speech playback and do not request `RECORD_AUDIO`.
- Configure iOS for playback, verify that no microphone indicator appears, and test interruptions,
  Bluetooth routing, lock-screen playback, backgrounding, and network transitions on real devices.
- Call `disconnect()` when the listener leaves. The SDK closes the local peer first and then calls
  the idempotent server leave endpoint.

The authoritative endpoint and wire-format documentation remains with the Intravo Interpretation
server and desktop application.
