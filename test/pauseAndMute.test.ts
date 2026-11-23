// Unit tests for the listener pause (0.4.0) and the PCM start/keep-alive fixes (0.4.1, 0.4.2).
//
// The property that matters most to host apps: the app's mute (for example, headphones
// unplugged) and the listener's pause are independent, and either one keeps the stream silent.
// A lock-screen "play" must never make audio audible while the app has it muted.
//
// The native modules are replaced with small fakes through node:test module mocks, so this runs
// in plain Node with no device. Run with `npm test`.
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

type Listener = () => void;

const native = {
  enabledControls: new Map<string, boolean>(),
  listeners: new Map<string, Listener[]>(),
  shown: [] as { state: string }[],
  contexts: [] as FakeContext[],
};

class FakeParam {
  value = 1;
}

class FakeNode {
  connected: unknown[] = [];
  started: unknown[][] = [];
  gain = new FakeParam();
  connect(target: unknown) {
    this.connected.push(target);
  }
  start(...args: unknown[]) {
    // Mirrors react-native-audio-api 0.13.6: start() defaults offset to -1 and rejects it.
    if (args.length < 2) throw new RangeError('offset must be non-negative');
    this.started.push(args);
  }
  enqueueBuffer() {}
  clearBuffers() {}
}

class FakeOscillator extends FakeNode {
  override start(...args: unknown[]) {
    this.started.push(args);
  }
}

class FakeContext {
  state = 'running';
  destination = { name: 'destination' };
  source = new FakeNode();
  gains: FakeNode[] = [];
  oscillators: FakeOscillator[] = [];
  constructor() {
    native.contexts.push(this);
  }
  createBufferQueueSource() {
    return this.source;
  }
  createGain() {
    const gain = new FakeNode();
    this.gains.push(gain);
    return gain;
  }
  createOscillator() {
    const oscillator = new FakeOscillator();
    this.oscillators.push(oscillator);
    return oscillator;
  }
  async resume() {}
  async close() {}
}

mock.module('react-native-audio-api', {
  namedExports: {
    AudioContext: FakeContext,
    decodeAudioData: async () => {
      throw new Error('not used');
    },
    PlaybackNotificationManager: {
      enableControl: async (control: string, enabled: boolean) => {
        native.enabledControls.set(control, enabled);
      },
      addEventListener: (name: string, callback: Listener) => {
        native.listeners.set(name, [...(native.listeners.get(name) ?? []), callback]);
        return { remove: () => undefined };
      },
      show: async (info: { state: string }) => {
        native.shown.push(info);
      },
      hide: async () => undefined,
    },
  },
});
mock.module('react-native-webrtc', {
  namedExports: { MediaStreamTrack: class {}, RTCPeerConnection: class {}, RTCSessionDescription: class {} },
});
mock.module('react-native-sse', { defaultExport: class {} });

// Loaded after the mocks are registered.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { InterpAiClient } = require('../src/InterpAiClient') as typeof import('../src/InterpAiClient');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { LockScreenCaptions } = require('../src/LockScreenCaptions') as typeof import('../src/LockScreenCaptions');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { PcmAudioSink } = require('../src/audio/PcmAudioSink') as typeof import('../src/audio/PcmAudioSink');

const flush = () => new Promise(resolve => setImmediate(resolve));

type Internals = {
  accessCode: string | null;
  remoteTrack: { _setVolume: (value: number) => void } | null;
  pcm: { setMuted: (muted: boolean) => void };
  lockScreen: InstanceType<typeof LockScreenCaptions>;
};

/** A client that behaves as if connect() succeeded, with spies on the audio outputs. */
function connectedClient(onPausedChange?: (paused: boolean) => void) {
  const client = new InterpAiClient({
    apiBaseUrl: 'https://listener.example.test',
    playInBackground: true,
    lockScreenControls: true,
    onPausedChange,
  });
  const internals = client as unknown as Internals;
  internals.accessCode = 'SYNTH-CODE';
  const pcmMuted: boolean[] = [];
  const setMuted = internals.pcm.setMuted.bind(internals.pcm);
  internals.pcm.setMuted = muted => {
    pcmMuted.push(muted);
    setMuted(muted);
  };
  const trackVolume: number[] = [];
  internals.remoteTrack = { _setVolume: value => trackVolume.push(value) };
  return { client, internals, pcmMuted, trackVolume };
}

function tap(action: 'playbackNotificationPlay' | 'playbackNotificationPause') {
  for (const listener of native.listeners.get(action) ?? []) listener();
}

beforeEach(() => {
  native.enabledControls.clear();
  native.listeners.clear();
  native.shown.length = 0;
  native.contexts.length = 0;
});

afterEach(() => {
  mock.restoreAll();
});

describe('InterpAiClient pause and mute', () => {
  it('pause silences PCM and WebRTC and reports the change', () => {
    const reported: boolean[] = [];
    const { client, pcmMuted, trackVolume } = connectedClient(paused => reported.push(paused));

    client.pause();

    assert.equal(client.isPaused(), true);
    assert.deepEqual(pcmMuted, [true]);
    assert.deepEqual(trackVolume, [0]);
    assert.deepEqual(reported, [true]);

    client.resume();

    assert.equal(client.isPaused(), false);
    assert.deepEqual(pcmMuted, [true, false]);
    assert.deepEqual(trackVolume, [0, 1]);
    assert.deepEqual(reported, [true, false]);
  });

  it('resuming while the app has muted keeps the stream silent', () => {
    const { client, pcmMuted, trackVolume } = connectedClient();

    client.setMuted(true);
    client.pause();
    client.resume();

    assert.equal(client.isPaused(), false);
    assert.deepEqual(pcmMuted, [true, true, true]);
    assert.deepEqual(trackVolume, [0, 0, 0]);
  });

  it('unmuting while paused keeps the stream silent', () => {
    const { client, pcmMuted, trackVolume } = connectedClient();

    client.pause();
    client.setMuted(true);
    client.setMuted(false);

    assert.deepEqual(pcmMuted, [true, true, true]);
    assert.deepEqual(trackVolume, [0, 0, 0]);
  });

  it('pause is a no-op before connect', () => {
    const reported: boolean[] = [];
    const { client, internals, pcmMuted } = connectedClient(paused => reported.push(paused));
    internals.accessCode = null;

    client.pause();

    assert.equal(client.isPaused(), false);
    assert.deepEqual(pcmMuted, []);
    assert.deepEqual(reported, []);
  });

  it('disconnect clears a pause and reports it', async () => {
    const reported: boolean[] = [];
    const { client } = connectedClient(paused => reported.push(paused));

    client.pause();
    await client.disconnect();

    assert.equal(client.isPaused(), false);
    assert.deepEqual(reported, [true, false]);
  });
});

describe('lock-screen play/pause', () => {
  it('enables only play and pause when lockScreenControls is on', async () => {
    const { internals } = connectedClient();

    internals.lockScreen.start('Synthetic Meeting', 'Español');
    await flush();
    await flush();

    for (const [control, enabled] of native.enabledControls) {
      assert.equal(enabled, control === 'play' || control === 'pause', control);
    }
    assert.equal(native.enabledControls.get('play'), true);
    assert.equal(native.enabledControls.get('pause'), true);
    assert.equal(native.enabledControls.get('seekTo'), false);
  });

  it('leaves every control off by default', async () => {
    const lockScreen = new LockScreenCaptions(true, false, async () => undefined);

    lockScreen.start('Synthetic Meeting', 'Español');
    await flush();
    await flush();

    assert.ok(native.enabledControls.size > 0);
    for (const enabled of native.enabledControls.values()) assert.equal(enabled, false);
    assert.equal(native.listeners.size, 0);
  });

  it('a lock-screen play does not unmute a stream the app has muted', async () => {
    const reported: boolean[] = [];
    const { client, internals, pcmMuted, trackVolume } = connectedClient(paused => reported.push(paused));
    internals.lockScreen.start('Synthetic Meeting', 'Español');
    await flush();
    await flush();

    client.setMuted(true);
    tap('playbackNotificationPause');
    tap('playbackNotificationPlay');

    assert.deepEqual(reported, [true, false]);
    assert.equal(pcmMuted.at(-1), true);
    assert.equal(trackVolume.at(-1), 0);
  });

  it('shows the paused state on the card', async () => {
    const { client, internals } = connectedClient();
    internals.lockScreen.start('Synthetic Meeting', 'Español');
    await flush();
    await flush();

    client.pause();
    await flush();
    await flush();

    assert.equal(native.shown.at(-1)?.state, 'paused');
  });

  it('ignores lock-screen taps after the session is hidden', async () => {
    const reported: boolean[] = [];
    const { internals } = connectedClient(paused => reported.push(paused));
    internals.lockScreen.start('Synthetic Meeting', 'Español');
    await flush();
    await flush();
    await internals.lockScreen.hide();

    tap('playbackNotificationPause');

    assert.deepEqual(reported, []);
  });
});

describe('PcmAudioSink', () => {
  it('starts the queue with an explicit zero offset and a silent keep-alive', async () => {
    const sink = new PcmAudioSink();

    await sink.activate();

    const context = native.contexts[0];
    assert.ok(context);
    assert.deepEqual(context.source.started, [[0, 0]]);
    assert.equal(context.oscillators.length, 1);
    const keepAlive = context.oscillators[0]!;
    assert.equal(keepAlive.started.length, 1);
    const silence = keepAlive.connected[0] as FakeNode;
    assert.equal(silence.gain.value, 0);
    assert.deepEqual(silence.connected, [context.destination]);
  });
});
