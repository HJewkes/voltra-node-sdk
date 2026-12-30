/**
 * VoltraClient
 *
 * High-level API for connecting to and controlling a single Voltra device.
 * Handles connection lifecycle, authentication, device settings, and telemetry.
 *
 * @example
 * ```typescript
 * import { VoltraClient, WebBLEAdapter, BLE } from '@voltras/node-sdk';
 *
 * const adapter = new WebBLEAdapter({ ble: BLE });
 * const client = new VoltraClient({ adapter });
 *
 * // Connect to device
 * const devices = await client.scan();
 * await client.connect(devices[0]);
 *
 * // Configure settings
 * await client.setWeight(50);
 * await client.setMode(TrainingMode.WeightTraining);
 *
 * // Listen for telemetry
 * client.onFrame((frame) => {
 *   console.log('Position:', frame.position, 'Velocity:', frame.velocity);
 * });
 *
 * // Start recording
 * await client.startRecording();
 * // ... workout ...
 * await client.stopRecording();
 *
 * // Cleanup
 * client.dispose();
 * ```
 *
 * ## Error behavior — every setter is connection-killing on failure
 *
 * Every device-facing setter (`setWeight`, `setChains`, `setEccentric`,
 * `setMode`, the isokinetic and damper/assist/band setters, the recording
 * primitives, the guided-load trigger, and `unloadDevice`) routes through
 * the private `writeFrame()` method. **A `writeFrame` failure flips the
 * client to `disconnected`, emits `ConnectionLossEvent`, and rethrows as
 * `ConnectionError(CONNECTION_LOST)`.** That means:
 *
 * - Catching a setter's error and retrying the same setter is futile — the
 *   client is no longer connected and the retry will throw with `'Not
 *   connected'` before reaching the wire.
 * - Recovery requires `await client.connect(...)` again (or `manager.connect`)
 *   before any further setter calls.
 * - Setters that mutate `settings` only do so on the *success* path.
 *
 * ## Requested vs confirmed (VW-402)
 *
 * A write landing on the wire is not the device agreeing. The client keeps
 * the two apart:
 *
 * - `settings` — last-known values. Survives a reconnect. A convenience, not
 *   evidence.
 * - `requestedSettings` — written, not yet echoed back.
 * - `confirmedSettings` — reported by the device on *this* connection.
 *   Cleared on disconnect.
 * - `motorState` — `'engaged'` / `'unloaded'` mean the device said so;
 *   `'pending'` means a motor command is unanswered; `'unknown'` means we do
 *   not know, including after a failed write.
 *
 * The motor primitives (`stopRecording`, `unloadDevice`, `endSet`) are the
 * one place this is enforced: each waits for a device report newer than the
 * one it saw before writing, re-reads state once if none arrives, and reports
 * `'unknown'` rather than assuming. A failed stop throws. The ordinary
 * setters still resolve on the write; their confirmation arrives later
 * through `onSettingsUpdate`.
 */

import type { BLEAdapter } from '../bluetooth/adapters/types';
import { PeripheralAdapterBridge } from './peripheral-adapter-bridge';
import type { DiscoveredDevice } from '../bluetooth/models/device';
import type { VoltraConnectionState } from '../voltra/models/connection';
import { DEFAULT_SETTINGS } from '../voltra/models/device';
import type {
  VoltraDeviceSettings,
  VoltraMotorState,
  VoltraPartialSettings,
  VoltraRecordingState,
} from '../voltra/models/device';
import { isValidVoltraTransition } from '../voltra/models/connection';
import { filterVoltraDevices } from '../voltra/models/device-filter';
import { Auth, Init, Timing, Workout } from '../voltra/protocol/constants';
import {
  getWeightCommand,
  getChainsCommand,
  getEccentricCommand,
  getInverseChainsCommand,
  getModeCommand,
  getAvailableWeights as getAvailableWeightValues,
  getAvailableChains as getAvailableChainValues,
  getAvailableEccentric as getAvailableEccentricValues,
  getAvailableInverseChains as getAvailableInverseChainsValues,
  getAvailableModes,
  getDamperLevelCommand,
  getAssistModeCommand,
  getBandMaxForceCommand,
  getIsokineticTargetSpeedCommand,
  getIsokineticEccModeCommand,
  getIsokineticEccSpeedLimitCommand,
  getIsokineticEccConstWeightCommand,
  getIsokineticEccOverloadWeightCommand,
  getAvailableDamperLevels,
  getAvailableBandMaxForce,
  getAvailableIsokineticTargetSpeeds,
  getAvailableIsokineticEccSpeedLimits,
  getAvailableIsokineticEccConstWeights,
  getAvailableIsokineticEccOverloadWeights,
  getTelemetryRateCommand,
  getAvailableTelemetryRates,
  getTelemetrySubscribeCommand,
  getCableTriggerCommand,
  getResistanceExperienceCommand,
} from '../voltra/protocol/commands';
import { TrainingMode } from '../voltra/protocol/constants';
import {
  ROW_START_ACTION_CODES,
  buildRowScrSwitchFrame,
  buildVendorStateRefreshFrame,
} from '../voltra/protocol/rowing-frames';
import { delay } from '../shared/utils';
import { createNotificationHandler } from './notification-dispatcher';
import { setupDisconnectMonitor, attemptReconnect } from './reconnect-handler';
import { ReassertScheduler } from './scheduler';
import {
  ConnectionError,
  ConnectionRefusedError,
  DeviceStateUnknownError,
  AuthenticationError,
  NotConnectedError,
  InvalidSettingError,
  CommandError,
  TimeoutError,
  VoltraSDKError,
  ErrorCode,
} from '../errors';
import type {
  VoltraClientOptions,
  VoltraClientState,
  VoltraClientEvent,
  VoltraClientEventListener,
  FrameListener,
  RawFrameListener,
  ModeConfirmedListener,
  SettingsUpdateListener,
  StateDumpListener,
  BatteryUpdateListener,
  PerRepListener,
  SummaryListener,
  SetSummaryListener,
  InProgressListener,
  ScanOptions,
  RowingDistancePreset,
  GuidedLoadOptions,
  GuidedLoadState,
  GuidedLoadStateListener,
  BatteryUpdateEvent,
  RawFrameEvent,
  ModeChangeEvent,
  ConnectionStateChangeEvent,
  ConnectionLossEvent,
  GuidedLoadStateEvent,
  ModeRevertEvent,
  BatteryUpdateEventListener,
  RawFrameEventListener,
  ModeChangeEventListener,
  ConnectionStateChangeEventListener,
  ConnectionLossEventListener,
  GuidedLoadStateEventListener,
  ModeRevertEventListener,
  BatteryUpdate,
  RawFrame,
  ModeChange,
  ConnectionStateChange,
  ConnectionLoss,
  GuidedLoadStatePayload,
  ModeRevert,
} from './types';
import type { DeviceSettings } from '../voltra/protocol/types';
import { buildCoreStateReadFrame } from '../voltra/protocol/device-state';
import type { MotorReport } from '../voltra/protocol/device-state';
import {
  buildGuidedLoadTriggerFrame,
  buildGuidedLoadStatusReadFrame,
  buildGuidedLoadExitFrame,
  decodeGuidedLoadStatus,
  GUIDED_LOAD_MODE_ARMED,
  GUIDED_LOAD_MODE_ACTIVE,
  type GuidedLoadStatusFields,
} from '../voltra/protocol/guided-load';

/**
 * Default client options.
 *
 * `adapter` and `peripheral` are mutually exclusive — both omitted from
 * defaults; the constructor decides which path to take based on which
 * was supplied.
 */
const DEFAULT_OPTIONS: Required<Omit<VoltraClientOptions, 'adapter' | 'peripheral'>> = {
  autoReconnect: false,
  maxReconnectAttempts: 3,
  reconnectDelayMs: 1000,
  motorConfirmationTimeoutMs: 2000,
  acceptanceTimeoutMs: 30000,
};

/**
 * A caller parked on the next motor report. `check` re-tests the pending
 * condition when a report lands; `abort` settles the wait as unconfirmed
 * when the connection goes away.
 */
interface MotorReportWaiter {
  check: () => void;
  abort: () => void;
}

/**
 * High-level client for connecting to and controlling a Voltra device.
 */
export class VoltraClient {
  // Options
  private readonly options: Required<Omit<VoltraClientOptions, 'adapter' | 'peripheral'>>;

  // Adapter — legacy path; populated either directly from
  // `options.adapter` or synthesized from `options.peripheral` via the
  // `PeripheralAdapterBridge`. All internal BLE I/O routes through here.
  private adapter: BLEAdapter | null;

  /**
   * Bridge instance when constructed with `{ peripheral }`. Held so
   * `dispose()` can release the peripheral subscriptions and so
   * `unsafeDiagnostics()` can return the underlying typed peripheral.
   */
  private peripheralBridge: PeripheralAdapterBridge | null = null;

  // State
  private _connectionState: VoltraConnectionState = 'disconnected';
  private _connectedDeviceId: string | null = null;
  private _connectedDeviceName: string | null = null;
  private _settings: VoltraDeviceSettings = { ...DEFAULT_SETTINGS };
  private _requestedSettings: VoltraPartialSettings = {};
  private _confirmedSettings: VoltraPartialSettings = {};
  private _recordingState: VoltraRecordingState = 'idle';

  // VW-402: what the device last said about the cable motor, and enough
  // bookkeeping to tell a report that answers the command we just wrote from
  // one that arrived before it. `_motorReportGeneration` counts reports that
  // carried the engagement register; a command records the count before its
  // write and only accepts a report from a later generation.
  private _motorState: VoltraMotorState = 'unknown';
  private _motorReportGeneration = 0;
  private _lastMotorReport: MotorReport | null = null;
  private readonly motorReportWaiters = new Set<MotorReportWaiter>();

  // VW-403: the connection is not established until the device reports that
  // it accepted it, and control values are not known until it reports them.
  private acceptanceWaiter: ((report: { accepted: boolean; status: number }) => void) | null = null;
  /**
   * An acceptance report that landed before anyone waited for it. The device
   * can answer the handshake finish while the init writes are still settling,
   * so the report is latched rather than dropped.
   */
  private pendingAcceptance: { accepted: boolean; status: number } | null = null;
  private _coreStateConfirmed = false;
  private _isReconnecting = false;
  private _reconnectAttempt = 0;
  private _error: Error | null = null;
  private _lastConnectedDevice: DiscoveredDevice | null = null;

  // Notification handling
  private notificationUnsubscribe: (() => void) | null = null;

  // Event listeners
  private listeners: Set<VoltraClientEventListener> = new Set();
  private frameListeners: Set<FrameListener> = new Set();
  private rawFrameListeners: Set<RawFrameListener> = new Set();
  private perRepListeners: Set<PerRepListener> = new Set();
  private summaryListeners: Set<SummaryListener> = new Set();
  private setSummaryListeners: Set<SetSummaryListener> = new Set();
  private inProgressListeners: Set<InProgressListener> = new Set();
  private modeConfirmedListeners: Set<ModeConfirmedListener> = new Set();
  private settingsUpdateListeners: Set<SettingsUpdateListener> = new Set();
  private stateDumpListeners: Set<StateDumpListener> = new Set();
  private batteryUpdateListeners: Set<BatteryUpdateListener> = new Set();
  private guidedLoadStateListeners: Set<GuidedLoadStateListener> = new Set();

  // Phase 6 wrapper listeners — fire alongside the bare-value listeners.
  private batteryUpdateEventListeners: Set<BatteryUpdateEventListener> = new Set();
  private rawFrameEventListeners: Set<RawFrameEventListener> = new Set();
  private modeChangeEventListeners: Set<ModeChangeEventListener> = new Set();
  private connectionStateChangeEventListeners: Set<ConnectionStateChangeEventListener> = new Set();
  private connectionLossEventListeners: Set<ConnectionLossEventListener> = new Set();
  private guidedLoadStateEventListeners: Set<GuidedLoadStateEventListener> = new Set();
  private modeRevertEventListeners: Set<ModeRevertEventListener> = new Set();

  // Phase 6: per-connection monotonic event sequence number. Resets to 0 on
  // each successful `connect()` (initial assignment + every connect entry).
  private _eventSeq = 0;

  // Phase 6: mode-revert detection. Captures the last `setMode()` target +
  // a 2s confirmation window. When a `ModeChangeEvent` arrives with
  // `to !== expectedMode` inside the window, the SDK fires
  // `onModeRevertEvent` and clears the latch.
  private _expectedMode: TrainingMode | null = null;
  private _expectedModeExpiresAt = 0;
  private _lastConfirmedMode: TrainingMode | null = null;

  // Phase 6: target weight passed to the most recent startGuidedLoad() call.
  // Surfaced in GuidedLoadStateEvent.weightLbs.
  private _guidedLoadTargetWeightLbs: number | null = null;

  // Phase 6: latched true while a user-initiated `disconnect()` is in flight
  // so the adapter-level disconnect callback (routed through
  // `handleUnexpectedDisconnect`) suppresses ConnectionLossEvent — voluntary
  // disconnects are not "losses." Reset on the next `connect()`.
  private _voluntaryDisconnectInFlight = false;

  // Guided-load state machine (Phase 1g, @experimental)
  private _guidedLoadActive = false;
  private _guidedLoadState: GuidedLoadState = {
    phase: 'idle',
    countdownRemainingMs: null,
    fitnessModeRaw: null,
  };
  private guidedLoadPollTimer: ReturnType<typeof setInterval> | null = null;
  private guidedLoadEndTimer: ReturnType<typeof setTimeout> | null = null;

  // <Bug-22> Rowing two-stage entry state
  /** Whether `enterRowMode()` has run since the last cleanup() / setMode() / stop. */
  private _rowSubMenuOpen = false;
  /**
   * Whether `startRow()` has run since the last cleanup() / setMode() / stop. The
   * SDK can't yet decode confirmation frames, so this flag reflects
   * "command issued" rather than "device confirmed live."
   */
  private _rowStarted = false;
  private readonly rowReassertScheduler = new ReassertScheduler();
  /** How often a row was called off. A row start notes it to see a stop that came meanwhile. */
  private rowCallOffs = 0;
  // </Bug-22>

  // Bootstrap-replay buffer: caches the most recent settings cascade so a
  // listener attached AFTER `connect()` resolves still sees the bootstrap
  // settings. Cleared in `cleanup()`. Added 0.6.2 to fix the bridge-bootstrap
  // timing window where consumers can't realistically attach listeners
  // synchronously inside connect().
  private _lastDeviceSettings: DeviceSettings | null = null;

  // Disposed flag
  private disposed = false;

  constructor(options: VoltraClientOptions = {}) {
    if (options.adapter && options.peripheral) {
      throw new Error(
        'VoltraClient: pass `adapter` OR `peripheral`, not both. ' +
          'The peripheral path supersedes the adapter path.'
      );
    }
    this.options = { ...DEFAULT_OPTIONS, ...options };

    if (options.peripheral) {
      // New Phase 0 path: drive through a Peripheral. The bridge
      // adapts to the legacy BLEAdapter shape so the rest of
      // VoltraClient is unchanged.
      this.peripheralBridge = new PeripheralAdapterBridge(options.peripheral);
      this.adapter = this.peripheralBridge;
    } else {
      this.adapter = options.adapter ?? null;
    }
  }

  // ===========================================================================
  // Public Getters
  // ===========================================================================

  /**
   * Get current connection state.
   */
  get connectionState(): VoltraConnectionState {
    return this._connectionState;
  }

  /**
   * Check if connected to a device.
   */
  get isConnected(): boolean {
    return this._connectionState === 'connected';
  }

  /**
   * Check if currently reconnecting.
   */
  get isReconnecting(): boolean {
    return this._isReconnecting;
  }

  /**
   * Get connected device ID.
   */
  get connectedDeviceId(): string | null {
    return this._connectedDeviceId;
  }

  /**
   * Get connected device name.
   */
  get connectedDeviceName(): string | null {
    return this._connectedDeviceName;
  }

  /**
   * Get current device settings.
   */
  get settings(): VoltraDeviceSettings {
    return { ...this._settings };
  }

  /**
   * Values written to the device that it has not echoed back.
   *
   * A key here is a request, not a fact. Once the device reports the value it
   * moves to {@link confirmedSettings}.
   */
  get requestedSettings(): VoltraPartialSettings {
    return { ...this._requestedSettings };
  }

  /**
   * Values the device has reported on the current connection.
   *
   * Cleared on disconnect — a value confirmed by the last connection says
   * nothing about this one.
   */
  get confirmedSettings(): VoltraPartialSettings {
    return { ...this._confirmedSettings };
  }

  /**
   * What the device last said about the cable motor.
   *
   * `'engaged'` and `'unloaded'` are device-confirmed. `'pending'` means a
   * motor command is written and unanswered. `'unknown'` covers everything
   * else, including a failed write and a command the device never answered.
   */
  get motorState(): VoltraMotorState {
    return this._motorState;
  }

  /**
   * Get current recording state.
   */
  get recordingState(): VoltraRecordingState {
    return this._recordingState;
  }

  /**
   * Check if currently recording.
   */
  get isRecording(): boolean {
    return this._recordingState === 'active';
  }

  /**
   * Get last error.
   */
  get error(): Error | null {
    return this._error;
  }

  /**
   * Get full state snapshot.
   */
  get state(): VoltraClientState {
    return {
      connectionState: this._connectionState,
      isConnected: this.isConnected,
      isReconnecting: this._isReconnecting,
      connectedDeviceId: this._connectedDeviceId,
      connectedDeviceName: this._connectedDeviceName,
      settings: { ...this._settings },
      requestedSettings: { ...this._requestedSettings },
      confirmedSettings: { ...this._confirmedSettings },
      motorState: this._motorState,
      recordingState: this._recordingState,
      isRecording: this.isRecording,
      error: this._error,
    };
  }

  // ===========================================================================
  // Adapter Management
  // ===========================================================================

  /**
   * Set the BLE adapter to use.
   * Must be called before connect() if not provided in constructor.
   */
  setAdapter(adapter: BLEAdapter): void {
    this.ensureNotDisposed();
    if (this.isConnected) {
      throw new Error('Cannot change adapter while connected');
    }
    this.adapter = adapter;
  }

  /**
   * Get the current adapter.
   *
   * When the client is backed by a `Peripheral` (Phase 0+), this
   * returns the underlying legacy `BLEAdapter` if the peripheral was
   * built via the `LegacyAdapterPeripheral` shim — preserving backward
   * compatibility with mock-debug callers + test assertions that expect
   * the concrete adapter back. For peripherals from a non-legacy host
   * (e.g. a future noble-backed host), this returns the
   * `PeripheralAdapterBridge` itself, which still implements the full
   * `BLEAdapter` interface.
   */
  getAdapter(): BLEAdapter | null {
    if (this.peripheralBridge) {
      // Try to unwrap to the legacy adapter inside a LegacyAdapterPeripheral.
      const peripheral = this.peripheralBridge.peripheral as {
        adapter?: BLEAdapter;
      };
      if (peripheral.adapter) {
        return peripheral.adapter;
      }
      return this.peripheralBridge;
    }
    return this.adapter;
  }

  /**
   * Diagnostic byte-pipe accessor.
   *
   * Returns a narrowed surface for raw BLE writes + matched-response
   * collection. Used by tooling (voltras-mcp's `device.send_raw`,
   * protocol-byte sweeps, ad-hoc experimentation) that needs to send
   * a hand-built frame and observe the next inbound bytes.
   *
   * The deliberately-ugly name (`unsafeDiagnostics`) keeps it out of the
   * typical autocomplete path. Audit logging, command-allowlisting, and
   * mock-adapter rejection remain a CONSUMER concern (e.g. mcp). The SDK
   * surface here only owns:
   * - Single point of truth for "where does the byte go?" — uses the
   *   underlying `Peripheral.write()` (or legacy adapter `write()`),
   *   which catches `PeripheralLost` and flips the client to
   *   disconnected via the same path as `writeFrame()`.
   * - Listener attach/detach for response collection — the consumer
   *   passes a callback; we wire it through `adapter.onNotification`
   *   and return an unsubscribe.
   *
   * Throws `NotConnectedError` if the client is not connected. Callers
   * are responsible for any timing, audit, or matching logic.
   *
   * Returns `null` if the client has no adapter configured (constructor
   * was called without `adapter` or `peripheral`).
   */
  unsafeDiagnostics(): {
    write: (data: Uint8Array, options?: { withResponse?: boolean }) => Promise<void>;
    onResponse: (callback: (data: Uint8Array) => void) => () => void;
  } | null {
    if (!this.adapter) {
      return null;
    }
    const adapter = this.adapter;
    return {
      write: async (data, _options) => {
        // Run through ensureConnected so a half-dead link surfaces the
        // same `CONNECTION_LOST` error that the typed setters do —
        // diagnostic writers see consistent semantics with the rest of
        // the SDK.
        this.ensureConnected();
        try {
          await adapter.write(data);
        } catch (e) {
          // Mirror writeFrame's flip-to-disconnected + rethrow-as-
          // ConnectionError contract. The typed surface and the raw
          // surface both need to agree on what a failed write means
          // for the link.
          this.flipToDisconnected();
          const cause = e instanceof Error ? e : undefined;
          throw new ConnectionError(
            `BLE diagnostic write failed — link is functionally dead, reconnect required: ${this.getErrorMessage(e)}`,
            ErrorCode.CONNECTION_LOST,
            cause
          );
        }
      },
      onResponse: (callback) => adapter.onNotification(callback),
    };
  }

  // ===========================================================================
  // Discovery
  // ===========================================================================

  /**
   * Scan for Voltra devices.
   *
   * Note: In browser environments, this triggers the Web Bluetooth device picker.
   * The returned array will contain only the user-selected device.
   *
   * @param options Scan options
   * @returns Array of discovered Voltra devices
   */
  async scan(options: ScanOptions = {}): Promise<DiscoveredDevice[]> {
    this.ensureNotDisposed();
    this.ensureAdapter();

    if (this.peripheralBridge) {
      throw new Error(
        'VoltraClient.scan() is not supported when constructed with a `peripheral`. ' +
          'Use BluetoothHost.scan() at the host layer instead.'
      );
    }

    const { timeout = 10000, filterVoltra = true } = options;

    const devices = await this.adapter!.scan(timeout);
    return filterVoltra ? filterVoltraDevices(devices) : devices;
  }

  // ===========================================================================
  // Connection
  // ===========================================================================

  /**
   * Connect to a Voltra device.
   * Handles BLE connection, authentication, and initialization.
   *
   * @param device Device to connect to
   */
  async connect(device: DiscoveredDevice): Promise<void> {
    this.ensureNotDisposed();
    this.ensureAdapter();

    if (this.isConnected) {
      throw new ConnectionError('Already connected to a device', ErrorCode.ALREADY_CONNECTED);
    }

    this._error = null;
    this._lastConnectedDevice = device;

    // Phase 6: per-connection seq resets at the START of each connect attempt
    // so the `'disconnected → connecting'` ConnectionStateChangeEvent fired
    // below carries seq=1 for the new connection.
    this._eventSeq = 0;
    this._lastConfirmedMode = null;
    this._expectedMode = null;
    this._expectedModeExpiresAt = 0;
    this._voluntaryDisconnectInFlight = false;
    this.pendingAcceptance = null;

    try {
      // Connect. When backed by a pre-dialed Peripheral, the BLE-level
      // dial has already happened at the host layer — skip the legacy
      // adapter.connect() call (which is a no-op anyway through the
      // bridge but throws on unexpected status). Auth + init still run.
      this.setConnectionState('connecting');
      if (!this.peripheralBridge) {
        await this.adapter!.connect(device.id);
      }

      // Setup notification handler before auth
      this.setupNotificationHandler();

      // Authenticate
      this.setConnectionState('authenticating');
      await this.authenticate();

      // Initialize
      await this.initialize();

      // VW-403: the init writes landing is not the device agreeing. Wait for
      // its own acceptance report before calling this a connection.
      this.setConnectionState('awaitingAcceptance');
      await this.awaitAcceptance();

      this._connectedDeviceId = device.id;
      this._connectedDeviceName = device.name ?? null;
      // `_settings` is deliberately not reset: it is last-known values, and
      // it is now plainly separate from `confirmedSettings`, which starts
      // empty on every connection (VW-402).
      this.setConnectionState('connected');

      this.emit({ type: 'connected', deviceId: device.id, deviceName: device.name ?? null });

      // Setup disconnect handler for auto-reconnect
      this.setupDisconnectHandler();

      // Nothing about this connection's control values is known yet. Ask.
      await this.refreshDeviceState();
    } catch (e) {
      this.cleanup();
      this.setConnectionState('disconnected');

      const error = this.wrapError(e, 'Connection failed');
      this._error = error;
      this.emit({ type: 'error', error });
      throw error;
    }
  }

  /**
   * Disconnect from the current device.
   */
  async disconnect(): Promise<void> {
    if (!this._connectedDeviceId) {
      return;
    }

    const deviceId = this._connectedDeviceId;
    // Only the writes: until the link is closed, the device may still be rowing.
    this.callOffRow();

    // Mark this as a voluntary disconnect. The adapter's
    // `setConnectionState('disconnected')` (called inside
    // `adapter.disconnect()`) routes through `setupDisconnectMonitor` →
    // `handleUnexpectedDisconnect` while our state is still `'connected'`.
    // The latch makes that handler bail out entirely, so THIS method owns
    // the teardown: no auto-reconnect, no ConnectionLossEvent, and exactly
    // one `'disconnected'` emit (below).
    this._voluntaryDisconnectInFlight = true;

    try {
      // Best-effort release on the way out. Teardown must not block on a
      // device report, so this does not go through the confirming path —
      // which is why the motor state ends `'unknown'`, not `'unloaded'`.
      if (this._recordingState !== 'idle') {
        await this.writeFrame(Workout.STOP).catch(() => {});
        this._motorState = 'unknown';
      }

      await this.adapter?.disconnect();
    } catch (e) {
      console.warn('[VoltraClient] Disconnect error:', e);
    }

    this.cleanup();
    if (this._connectionState !== 'disconnected') {
      this.setConnectionState('disconnected');
    }
    this.emit({ type: 'disconnected', deviceId });
    this._voluntaryDisconnectInFlight = false;
  }

  // ===========================================================================
  // Device Settings
  // ===========================================================================

  /**
   * Set weight in pounds.
   *
   * @param lbs Weight (5-200, any integer value)
   */
  async setWeight(lbs: number): Promise<void> {
    this.ensureControlReady();

    const cmd = getWeightCommand(lbs);
    if (!cmd) {
      throw new InvalidSettingError('weight', lbs, getAvailableWeightValues());
    }

    try {
      await this.writeFrame(cmd);
      this.recordRequestedSetting('weight', lbs);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(`Failed to set weight: ${this.getErrorMessage(e)}`, 'setWeight');
    }
  }

  /**
   * Set chains (reverse resistance) in pounds.
   *
   * @param lbs Chains weight (0-100)
   */
  async setChains(lbs: number): Promise<void> {
    this.ensureControlReady();

    const cmd = getChainsCommand(lbs);
    if (!cmd) {
      throw new InvalidSettingError('chains', lbs, getAvailableChainValues());
    }

    try {
      await this.writeFrame(cmd);
      this.recordRequestedSetting('chains', lbs);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(`Failed to set chains: ${this.getErrorMessage(e)}`, 'setChains');
    }
  }

  /**
   * Set inverse chains weight.
   *
   * Inverse chains reduce resistance during the concentric (lifting) phase
   * and add resistance during the eccentric (lowering) phase - opposite of regular chains.
   *
   * @param lbs Inverse chains weight in pounds (0-100)
   */
  async setInverseChains(lbs: number): Promise<void> {
    this.ensureControlReady();

    const cmd = getInverseChainsCommand(lbs);
    if (!cmd) {
      throw new InvalidSettingError('inverseChains', lbs, getAvailableInverseChainsValues());
    }

    try {
      await this.writeFrame(cmd);
      this.recordRequestedSetting('inverseChains', lbs);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to set inverse chains: ${this.getErrorMessage(e)}`,
        'setInverseChains'
      );
    }
  }

  /**
   * Set eccentric overload weight (additional pounds applied during the
   * eccentric phase, on top of `setWeight`). The historic param name was
   * `percent`, which mis-described the unit — the value is pounds, not a
   * percentage of the base weight.
   *
   * @param overloadLbs Eccentric overload in pounds (-195 to +195).
   *   Positive values add load on the eccentric, negative values reduce
   *   it (assisted eccentric).
   */
  async setEccentric(overloadLbs: number): Promise<void> {
    this.ensureControlReady();

    const cmd = getEccentricCommand(overloadLbs);
    if (!cmd) {
      throw new InvalidSettingError('eccentric', overloadLbs, getAvailableEccentricValues());
    }

    try {
      await this.writeFrame(cmd);
      this.recordRequestedSetting('eccentric', overloadLbs);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(`Failed to set eccentric: ${this.getErrorMessage(e)}`, 'setEccentric');
    }
  }

  /**
   * Get available weight values.
   */
  getAvailableWeights(): number[] {
    return getAvailableWeightValues();
  }

  /**
   * Get available chains values.
   */
  getAvailableChains(): number[] {
    return getAvailableChainValues();
  }

  /**
   * Get available eccentric values.
   */
  getAvailableEccentric(): number[] {
    return getAvailableEccentricValues();
  }

  /**
   * Get available inverse chains values.
   */
  getAvailableInverseChains(): number[] {
    return getAvailableInverseChainsValues();
  }

  /**
   * Set training mode.
   *
   * **Complexity (call-site surprises).**
   *
   * - **Rowing is a multi-step state machine.** Setting `TrainingMode.Rowing`
   *   does NOT issue the strength-arm. It auto-routes to the two-stage
   *   {@link enterRowMode} + {@link startRow} (Just Row, no preset) sequence,
   *   then arms an internal reassert scheduler that re-issues the
   *   screen-switch and vendor-refresh pair at `+750 / +1750 / +3000 ms`. Advanced callers who
   *   need a distance preset must call the two primitives directly. Setting a
   *   non-Rowing mode after Rowing cancels the scheduler and clears the
   *   `_rowSubMenuOpen` / `_rowStarted` flags.
   *
   * - **Every call arms the 2s mode-revert latch.** The expected mode is
   *   stashed via `armExpectedMode`; if the device confirms a different mode
   *   within 2 seconds the SDK synthesizes a `ModeRevertEvent` (observable
   *   via {@link onModeRevertEvent}). The latch self-clears after the window
   *   so a user-initiated mode change via the device UI doesn't trip it.
   *
   * **Bug 22 rationale.** Rowing is the only workout state that does not
   * respond to the strength-arm primitive. Writing it while the device is on
   * the rowing screen is silently reinterpreted as a strength session,
   * reverting the rowing flow — HIGH safety severity. The two-stage path
   * commits via the screen-switch action codes, which is the only correct
   * primitive for Rowing.
   *
   * @param mode Training mode to set.
   */
  async setMode(mode: TrainingMode): Promise<void> {
    this.ensureControlReady();

    // <Bug-22> Auto-route Rowing to the two-stage entry — never the
    // strength-arm. Default to Just Row; advanced callers that need a
    // distance preset must use enterRowMode() + startRow(distance) directly.
    if (mode === TrainingMode.Rowing) {
      this.armExpectedMode(mode);
      await this.enterRowMode();
      await this.startRow();
      return;
    }

    // Reset rowing state if user is moving to a non-Rowing mode.
    this.endRow();
    // </Bug-22>

    const cmd = getModeCommand(mode);
    if (!cmd) {
      throw new InvalidSettingError('mode', mode, getAvailableModes());
    }

    this.armExpectedMode(mode);

    try {
      await this.writeFrame(cmd);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(`Failed to set mode: ${this.getErrorMessage(e)}`, 'setMode');
    }
  }

  /**
   * Phase 6: arm the mode-revert latch with a 2-second confirmation window.
   * If the device confirms a different mode within the window we synthesize
   * a `ModeRevertEvent`. After the window expires the latch self-clears so
   * spontaneous user-initiated mode changes (e.g. via the device UI) don't
   * trip the revert detector.
   */
  private armExpectedMode(mode: TrainingMode): void {
    this._expectedMode = mode;
    this._expectedModeExpiresAt = Date.now() + 2000;
  }

  // <Bug-22>
  // ===========================================================================
  // Rowing Two-Stage Entry (Bug 22)
  // ===========================================================================
  //
  // Rowing commits via a screen-switch write followed by a vendor state-refresh
  // pulse, NOT via the strength-mode GO. The original SDK's `setMode(Rowing)` +
  // `startRecording()` flow silently issued the strength-mode GO during
  // session_start, which caused the device to revert out of rowing mid-
  // session — Bug 22, HIGH safety severity.
  //
  // The new two-stage API is:
  //
  //   await client.enterRowMode();          // opens Just-Row / Distance menu
  //   await client.startRow();              // commits Just-Row (no preset)
  //   // -- or --
  //   await client.startRow('M500');        // commits 500 m preset

  /**
   * Stage 1 of Rowing entry — open the rowing sub-menu (Just Row /
   * Distance presets) without engaging resistance.
   *
   * Sends the existing set-Rowing-mode frame. After this
   * returns successfully the device is on the rowing screen but
   * the mode register still reads ready; the cable must NOT engage. Call
   * {@link startRow} to commit into a live rowing session.
   *
   * Idempotent — calling repeatedly is safe.
   *
   * @throws CommandError when a stop, a mode change or a disconnect called the row off meanwhile.
   */
  async enterRowMode(): Promise<void> {
    this.ensureControlReady();

    const cmd = getModeCommand(TrainingMode.Rowing);
    if (!cmd) {
      throw new CommandError('Rowing mode command not available in protocol data', 'enterRowMode');
    }

    const callOffs = this.rowCallOffs;
    try {
      await this.writeFrame(cmd);
      this.assertRowNotCalledOff(callOffs, 'enterRowMode');
      this._rowSubMenuOpen = true;
      this._rowStarted = false;
    } catch (e) {
      if (e instanceof ConnectionError || e instanceof CommandError) throw e;
      throw new CommandError(
        `Failed to enter row mode: ${this.getErrorMessage(e)}`,
        'enterRowMode'
      );
    }
  }

  /**
   * Stage 2 of Rowing entry — commit into a live rowing session.
   *
   * Writes the screen-switch with the action that picks the preset screen,
   * followed by the vendor state-refresh pulse. Schedules three reassert
   * ticks at +750 / +1750 / +3000 ms to recover from BLE-flake drops where
   * the device silently fails to enter rowing-active.
   *
   * Successful commit (verified externally — the SDK does not yet decode
   * the confirmation frames) the device reports rowing-active, moves to the
   * rowing screen, and starts rowing telemetry.
   *
   * Note on distance presets: the device does not receive a native
   * target-distance register — the screen-switch only selects the preset
   * *screen*. The client app enforces stroke targets
   * (`50m=10×5`, `5000m=1000×5`); SDK consumers are expected to do the
   * same comparing live distance from the rowing summary stream.
   *
   * Must be preceded by {@link enterRowMode}; otherwise this throws.
   *
   * @param distance Optional preset — pass `'JustRow'` (or omit) for a
   *   free row; `'M50'` is independently verified, the rest are inferred.
   * @throws CommandError when a stop, a mode change or a disconnect called the row off meanwhile.
   *   Nothing more is sent then, and no reassert is scheduled.
   */
  async startRow(distance: RowingDistancePreset = 'JustRow'): Promise<void> {
    this.ensureControlReady();

    if (!this._rowSubMenuOpen) {
      throw new CommandError(
        'startRow() requires enterRowMode() first. Call client.enterRowMode() ' +
          'before client.startRow().',
        'startRow'
      );
    }

    const action = ROW_START_ACTION_CODES[distance];
    if (action === undefined) {
      throw new InvalidSettingError(
        'rowingDistance',
        distance,
        Object.keys(ROW_START_ACTION_CODES)
      );
    }

    const scrSwitch = buildRowScrSwitchFrame(action);
    const refresh = buildVendorStateRefreshFrame();

    const callOffs = this.rowCallOffs;
    try {
      await this.writeFrame(scrSwitch);
      this.assertRowNotCalledOff(callOffs, 'startRow');
      await this.writeFrame(refresh);
      this.assertRowNotCalledOff(callOffs, 'startRow');
      this._rowStarted = true;
    } catch (e) {
      if (e instanceof ConnectionError || e instanceof CommandError) throw e;
      throw new CommandError(`Failed to start row: ${this.getErrorMessage(e)}`, 'startRow');
    }

    // Schedule reassert ticks. Each tick re-issues the same screen-switch +
    // vendor refresh pair. Cancellation happens automatically on the next
    // arm() / cancel() / mode-change. The action code is captured by
    // closure so a subsequent startRow() with a different distance only
    // affects the new attempt.
    this.rowReassertScheduler.arm(async (attemptId) => {
      // Bail out if the attempt was superseded or the client is no longer
      // connected — the scheduler also checks attemptId, but this guards
      // against post-cleanup re-entry.
      if (!this.isConnected) return;
      if (attemptId !== this.rowReassertScheduler.currentAttemptId) return;
      try {
        await this.adapter!.write(scrSwitch);
        // A stop may have been written behind the first of the pair.
        if (callOffs !== this.rowCallOffs) return;
        await this.adapter!.write(refresh);
      } catch (e) {
        // Reassert failures are non-fatal — we'll have at least one more
        // tick and the next user-initiated startRow() can recover. Surface
        // the error via the standard event channel so observability tools
        // can pick it up.
        const error =
          e instanceof Error ? e : new Error(`Reassert tick failed: ${this.getErrorMessage(e)}`);
        this._error = error;
        this.emit({ type: 'error', error });
      }
    });
  }

  /**
   * Send nothing more for a row: no pending reassert, and not the rest of a start or a reassert
   * that is still going out. Called before the stop is written, so that the stop comes last.
   */
  private callOffRow(): void {
    this.rowCallOffs += 1;
    this.rowReassertScheduler.cancel();
  }

  /** {@link callOffRow}, and the client no longer counts as rowing. */
  private endRow(): void {
    this.callOffRow();
    this._rowSubMenuOpen = false;
    this._rowStarted = false;
  }

  private assertRowNotCalledOff(callOffs: number, command: string): void {
    if (callOffs === this.rowCallOffs) return;
    throw new CommandError('The row start was called off before it finished', command);
  }

  /**
   * True if {@link startRow} has been called since the last connect /
   * mode-change / stop. This reflects "command issued" — not necessarily
   * "device confirmed live" (the SDK doesn't yet decode confirmation
   * frames). Used by upstream MCP / mobile layers to gate session_start.
   */
  get isRowingActive(): boolean {
    return this._rowStarted;
  }
  // </Bug-22>

  /**
   * Get available training modes.
   */
  getAvailableModes(): TrainingMode[] {
    return getAvailableModes();
  }

  // ===========================================================================
  // Mode-Config Setters (added in 0.6.0)
  // ===========================================================================
  //
  // Settings persist GLOBALLY across mode switches. Resolves on adapter.write
  // completion; no modeConfirmation notification is emitted for these
  // setters. `client.settings` does not currently reflect these values;
  // the device does not echo them in settings-update notifications as of
  // protocol v0.5.0.

  /**
   * Set damper level.
   *
   * Settings persist GLOBALLY across mode switches. Resolves on adapter.write
   * completion; no modeConfirmation notification is emitted for these setters.
   *
   * Note: the underlying value is 0-9; the Voltra UI displays this as N+1
   * (i.e. level 0 -> "1" in the app).
   *
   * Reflected in `client.settings.damperLevel` once the device emits the next
   * `settingsUpdate` notification.
   *
   * @param level Damper level (0-9)
   */
  async setDamperLevel(level: number): Promise<void> {
    this.ensureControlReady();

    const cmd = getDamperLevelCommand(level);
    if (!cmd) {
      throw new InvalidSettingError('damperLevel', level, getAvailableDamperLevels());
    }

    try {
      await this.writeFrame(cmd);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to set damper level: ${this.getErrorMessage(e)}`,
        'setDamperLevel'
      );
    }
  }

  /**
   * Set assist mode (off / on).
   *
   * Settings persist GLOBALLY across mode switches. Resolves on adapter.write
   * completion; no modeConfirmation notification is emitted for these setters.
   *
   * Note: `client.settings` does not currently reflect this value; the device
   * does not echo it in settings-update notifications as of protocol v0.5.0.
   *
   * @param mode 'off' or 'on'
   */
  async setAssistMode(mode: 'off' | 'on'): Promise<void> {
    this.ensureControlReady();

    const cmd = getAssistModeCommand(mode);
    if (!cmd) {
      throw new InvalidSettingError('assistMode', mode, ['off', 'on']);
    }

    try {
      await this.writeFrame(cmd);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to set assist mode: ${this.getErrorMessage(e)}`,
        'setAssistMode'
      );
    }
  }

  /**
   * Set resistance band max force.
   *
   * Settings persist GLOBALLY across mode switches. Resolves on adapter.write
   * completion; no modeConfirmation notification is emitted for these setters.
   *
   * Note: `client.settings` does not currently reflect this value; the device
   * does not echo it in settings-update notifications as of protocol v0.5.0.
   *
   * @param lbs Max force in pounds (15-70)
   */
  async setBandMaxForce(lbs: number): Promise<void> {
    this.ensureControlReady();

    const cmd = getBandMaxForceCommand(lbs);
    if (!cmd) {
      throw new InvalidSettingError('bandMaxForce', lbs, getAvailableBandMaxForce());
    }

    try {
      await this.writeFrame(cmd);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to set band max force: ${this.getErrorMessage(e)}`,
        'setBandMaxForce'
      );
    }
  }

  /**
   * Set isokinetic target speed.
   *
   * Settings persist GLOBALLY across mode switches. Resolves on adapter.write
   * completion; no modeConfirmation notification is emitted for these setters.
   *
   * Unit conversion: input is mm/s. The Voltra UI shows the same value
   * divided by 1000 (m/s) — e.g. 1500 mm/s renders as "1.5 m/s".
   *
   * Note: `client.settings` does not currently reflect this value; the device
   * does not echo it in settings-update notifications as of protocol v0.5.0.
   *
   * @param mmPerSec Target speed in mm/s (0-2000, step 10)
   */
  async setIsokineticTargetSpeed(mmPerSec: number): Promise<void> {
    this.ensureControlReady();

    const cmd = getIsokineticTargetSpeedCommand(mmPerSec);
    if (!cmd) {
      throw new InvalidSettingError(
        'isokineticTargetSpeed',
        mmPerSec,
        getAvailableIsokineticTargetSpeeds()
      );
    }

    try {
      await this.writeFrame(cmd);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to set isokinetic target speed: ${this.getErrorMessage(e)}`,
        'setIsokineticTargetSpeed'
      );
    }
  }

  /**
   * Set isokinetic eccentric mode.
   *
   * Settings persist GLOBALLY across mode switches. Resolves on adapter.write
   * completion; no modeConfirmation notification is emitted for these setters.
   *
   * Note: `client.settings` does not currently reflect this value; the device
   * does not echo it in settings-update notifications as of protocol v0.5.0.
   *
   * @param mode 'isokinetic' or 'constant'
   */
  async setIsokineticEccMode(mode: 'isokinetic' | 'constant'): Promise<void> {
    this.ensureControlReady();

    const cmd = getIsokineticEccModeCommand(mode);
    if (!cmd) {
      throw new InvalidSettingError('isokineticEccMode', mode, ['isokinetic', 'constant']);
    }

    try {
      await this.writeFrame(cmd);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to set isokinetic eccentric mode: ${this.getErrorMessage(e)}`,
        'setIsokineticEccMode'
      );
    }
  }

  /**
   * Set isokinetic eccentric speed limit.
   *
   * Settings persist GLOBALLY across mode switches. Resolves on adapter.write
   * completion; no modeConfirmation notification is emitted for these setters.
   *
   * Note: `client.settings` does not currently reflect this value; the device
   * does not echo it in settings-update notifications as of protocol v0.5.0.
   *
   * @param mmPerSec Speed limit in mm/s; 0 = auto
   */
  async setIsokineticEccSpeedLimit(mmPerSec: number): Promise<void> {
    this.ensureControlReady();

    const cmd = getIsokineticEccSpeedLimitCommand(mmPerSec);
    if (!cmd) {
      throw new InvalidSettingError(
        'isokineticEccSpeedLimit',
        mmPerSec,
        getAvailableIsokineticEccSpeedLimits()
      );
    }

    try {
      await this.writeFrame(cmd);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to set isokinetic eccentric speed limit: ${this.getErrorMessage(e)}`,
        'setIsokineticEccSpeedLimit'
      );
    }
  }

  /**
   * Set isokinetic eccentric constant-mode weight.
   *
   * Settings persist GLOBALLY across mode switches. Resolves on adapter.write
   * completion; no modeConfirmation notification is emitted for these setters.
   *
   * Warning: when set on a connected device, this command causes an audible
   * beep on the unit — possibly a safety/range cue from the firmware. The
   * command itself succeeds and the value is applied.
   *
   * Note: `client.settings` does not currently reflect this value; the device
   * does not echo it in settings-update notifications as of protocol v0.5.0.
   *
   * @param lbs Weight in pounds (0-200)
   */
  async setIsokineticEccConstWeight(lbs: number): Promise<void> {
    this.ensureControlReady();

    const cmd = getIsokineticEccConstWeightCommand(lbs);
    if (!cmd) {
      throw new InvalidSettingError(
        'isokineticEccConstWeight',
        lbs,
        getAvailableIsokineticEccConstWeights()
      );
    }

    try {
      await this.writeFrame(cmd);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to set isokinetic eccentric constant weight: ${this.getErrorMessage(e)}`,
        'setIsokineticEccConstWeight'
      );
    }
  }

  /**
   * Set isokinetic eccentric overload-mode weight.
   *
   * Settings persist GLOBALLY across mode switches. Resolves on adapter.write
   * completion; no modeConfirmation notification is emitted for these setters.
   *
   * Warning: when set on a connected device, this command causes an audible
   * beep on the unit — possibly a safety/range cue from the firmware. The
   * command itself succeeds and the value is applied.
   *
   * Note: `client.settings` does not currently reflect this value; the device
   * does not echo it in settings-update notifications as of protocol v0.5.0.
   *
   * @param lbs Weight in pounds (0-200)
   */
  async setIsokineticEccOverloadWeight(lbs: number): Promise<void> {
    this.ensureControlReady();

    const cmd = getIsokineticEccOverloadWeightCommand(lbs);
    if (!cmd) {
      throw new InvalidSettingError(
        'isokineticEccOverloadWeight',
        lbs,
        getAvailableIsokineticEccOverloadWeights()
      );
    }

    try {
      await this.writeFrame(cmd);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to set isokinetic eccentric overload weight: ${this.getErrorMessage(e)}`,
        'setIsokineticEccOverloadWeight'
      );
    }
  }

  /** Get available damper levels (0-9). */
  getAvailableDamperLevels(): number[] {
    return getAvailableDamperLevels();
  }

  /** Get available resistance band max-force values (lbs). */
  getAvailableBandMaxForce(): number[] {
    return getAvailableBandMaxForce();
  }

  /** Get available isokinetic target speeds (mm/s). */
  getAvailableIsokineticTargetSpeeds(): number[] {
    return getAvailableIsokineticTargetSpeeds();
  }

  /** Get available isokinetic eccentric speed limits (mm/s; 0 = auto). */
  getAvailableIsokineticEccSpeedLimits(): number[] {
    return getAvailableIsokineticEccSpeedLimits();
  }

  /** Get available isokinetic eccentric constant-mode weights (lbs). */
  getAvailableIsokineticEccConstWeights(): number[] {
    return getAvailableIsokineticEccConstWeights();
  }

  /** Get available isokinetic eccentric overload-mode weights (lbs). */
  getAvailableIsokineticEccOverloadWeights(): number[] {
    return getAvailableIsokineticEccOverloadWeights();
  }

  // ===========================================================================
  // QoL Setters (added in 0.6.0, @experimental)
  // ===========================================================================
  //
  // The four setters below come from the generated protocol data. Their
  // register definitions are validated, but the setters themselves are not
  // validated end-to-end on-device. The protocol bytes are correct;
  // device-side behavior may produce side effects not yet documented. File an
  // issue if observed behavior differs from expectation.

  /**
   * Set telemetry frame emission rate.
   *
   * Settings persist GLOBALLY across mode switches. Resolves on adapter.write
   * completion only.
   *
   * @experimental — the register definition is validated, but this setter is
   * not yet validated end-to-end on-device. The protocol bytes are correct; the
   * device-side behavior may produce side effects not yet documented. File
   * an issue if observed behavior differs from expectation.
   *
   * @param hz Telemetry frame emission rate in Hz
   */
  async setTelemetryRate(hz: number): Promise<void> {
    this.ensureControlReady();

    const cmd = getTelemetryRateCommand(hz);
    if (!cmd) {
      throw new InvalidSettingError('telemetryRate', hz, getAvailableTelemetryRates());
    }

    try {
      await this.writeFrame(cmd);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to set telemetry rate: ${this.getErrorMessage(e)}`,
        'setTelemetryRate'
      );
    }
  }

  /**
   * Set telemetry subscription state.
   *
   * Settings persist GLOBALLY across mode switches. Resolves on adapter.write
   * completion only.
   *
   * @experimental — the register definition is validated, but this setter is
   * not yet validated end-to-end on-device. The protocol bytes are correct; the
   * device-side behavior may produce side effects not yet documented. File
   * an issue if observed behavior differs from expectation.
   *
   * @param mode 'none' or 'all'
   */
  async setTelemetrySubscribe(mode: 'none' | 'all'): Promise<void> {
    this.ensureControlReady();

    const cmd = getTelemetrySubscribeCommand(mode);
    if (!cmd) {
      throw new InvalidSettingError('telemetrySubscribe', mode, ['none', 'all']);
    }

    try {
      await this.writeFrame(cmd);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to set telemetry subscribe: ${this.getErrorMessage(e)}`,
        'setTelemetrySubscribe'
      );
    }
  }

  /**
   * Set cable trigger state.
   *
   * Settings persist GLOBALLY across mode switches. Resolves on adapter.write
   * completion only.
   *
   * @experimental — the register definition is validated, but this setter is
   * not yet validated end-to-end on-device. The protocol bytes are correct; the
   * device-side behavior may produce side effects not yet documented. File
   * an issue if observed behavior differs from expectation.
   *
   * @param mode 'open' or 'close'
   */
  async setCableTrigger(mode: 'open' | 'close'): Promise<void> {
    this.ensureControlReady();

    const cmd = getCableTriggerCommand(mode);
    if (!cmd) {
      throw new InvalidSettingError('cableTrigger', mode, ['open', 'close']);
    }

    try {
      await this.writeFrame(cmd);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to set cable trigger: ${this.getErrorMessage(e)}`,
        'setCableTrigger'
      );
    }
  }

  /**
   * Set resistance experience preset.
   *
   * Settings persist GLOBALLY across mode switches. Resolves on adapter.write
   * completion only.
   *
   * @experimental — the register definition is validated, but this setter is
   * not yet validated end-to-end on-device. The protocol bytes are correct; the
   * device-side behavior may produce side effects not yet documented. File
   * an issue if observed behavior differs from expectation.
   *
   * @param mode 'intense' or 'standard'
   */
  async setResistanceExperience(mode: 'intense' | 'standard'): Promise<void> {
    this.ensureControlReady();

    const cmd = getResistanceExperienceCommand(mode);
    if (!cmd) {
      throw new InvalidSettingError('resistanceExperience', mode, ['intense', 'standard']);
    }

    try {
      await this.writeFrame(cmd);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to set resistance experience: ${this.getErrorMessage(e)}`,
        'setResistanceExperience'
      );
    }
  }

  /** Get available telemetry rates (Hz). @experimental */
  getAvailableTelemetryRates(): number[] {
    return getAvailableTelemetryRates();
  }

  /**
   * Ask the device to report its core control values (weight, motor state,
   * training mode) and wait for the reply.
   *
   * Runs once automatically after a connection is accepted. Call it again to
   * clear a {@link DeviceStateUnknownError} — the SDK never re-reads on its
   * own, so recovering from a device that stayed silent is the caller's
   * explicit decision.
   *
   * Resolves whether or not the device answers; read
   * {@link hasConfirmedState} to find out which happened.
   */
  async refreshDeviceState(): Promise<void> {
    this.ensureConnected();
    await this.writeFrame(buildCoreStateReadFrame());
    await this.waitForConfirmedState(this.options.motorConfirmationTimeoutMs);
  }

  /**
   * Whether the device has reported this connection's core control values.
   *
   * False until then, and false again after every disconnect. Control setters
   * throw {@link DeviceStateUnknownError} while it is false.
   */
  get hasConfirmedState(): boolean {
    return this._coreStateConfirmed;
  }

  // ===========================================================================
  // Unload (disengage motor via Workout.STOP)
  // ===========================================================================

  /**
   * Disengage the cable motor by sending `Workout.STOP` — the canonical
   * "stop resistance/tracking" primitive paired with `Workout.GO` (the
   * `startRecording` engage path).
   *
   * **Why this is needed.** The firmware's `startGuidedLoad` flow only
   * emits the visible "countdown" ceremony when the cable is fully
   * unloaded at trigger time. `exitGuidedLoad` clears the software-side
   * guided-load state but does NOT physically release residual cable
   * tension, so a subsequent `startGuidedLoad` short-circuits straight to
   * `phase: 'active'` with no countdown and no assisted-eccentric ramp.
   *
   * **Mechanism.** `Workout.STOP` is the canonical motor-disengage frame
   * (`connection-commands.ts:104` — "Stop resistance/tracking"). It is
   * the direct counterpart of `Workout.GO`, used by `stopRecording()`
   * via the active-recording guard. This method bypasses the recording-
   * state guard so it works as a generic pre-guided-load unload
   * regardless of whether a recording was ever started.
   *
   * Idempotent — safe to call when the cable is already slack; the
   * firmware accepts repeated STOP frames.
   *
   * **VW-402: resolving is not proof the cable released.** Read
   * {@link motorState} afterwards. It is `'unloaded'` only when the device
   * reported the release, and `'unknown'` when it did not — in which case the
   * recording state is left where it was rather than moved to idle. A failed
   * write throws and leaves the motor state `'unknown'`.
   */
  async unloadDevice(): Promise<void> {
    this.ensureConnected();

    const state = await this.writeMotorCommand(Workout.STOP, 'released', 'unloadDevice');
    if (state === 'unloaded' && this._recordingState !== 'idle') {
      this.setRecordingState('idle');
    }
  }

  // ===========================================================================
  // Guided-load (direct-load, Phase 1g, 0.6.3+, @experimental)
  // ===========================================================================
  //
  // The firmware "direct-load" flow ramps from a fixed start floor to the
  // user's target weight after a single trigger byte. After we send the
  // trigger, the device does NOT push any state-change frames — the SDK
  // must poll the 4 status registers every 500ms to observe the
  // READY → ACTIVE transition. This
  // method drives that polling for you and surfaces a `GuidedLoadState`
  // object via `onGuidedLoadState`.

  /**
   * Get current guided-load state snapshot.
   *
   * @experimental — see {@link startGuidedLoad}.
   */
  get guidedLoadState(): GuidedLoadState {
    return { ...this._guidedLoadState };
  }

  /**
   * Trigger the firmware direct-load flow at the supplied target weight.
   *
   * **This is a polled state machine, not a write-and-await.** The promise
   * resolves once the trigger has been written and the polling loop is armed
   * — observing the actual phase transitions requires subscribing to
   * {@link onGuidedLoadState} (or its event-shaped counterpart). Polling
   * stops automatically after the duration elapses (`phase: 'timeout'` if
   * the device never reached ACTIVE).
   *
   * **Sequence.**
   *
   *   1. {@link setWeight}`(targetWeightLbs)` — writes the target weight.
   *   2. Write the direct-load trigger frame.
   *   3. Transition `phase: 'idle' → 'armed'` synchronously so observers see
   *      the armed state even if the first poll response is delayed.
   *   4. `setInterval(pollGuidedLoadStatus, pollIntervalMs)` (default 500ms)
   *      reads the 4 status registers and advances the state machine.
   *   5. `setTimeout(stopPolling, pollDurationMs)` (default 18000ms) closes
   *      the window. The terminal phase is `'timeout'` if ACTIVE was never
   *      observed; `'exited'` if {@link exitGuidedLoad} was called; `'active'`
   *      on success.
   *
   * **Phase progression on a healthy run.** `armed → countdown → engaging →
   * active`. On a failed run: `armed → timeout` (no countdown ever observed)
   * or `armed → exited` (caller bailed via {@link exitGuidedLoad}).
   *
   * **Known firmware failure mode — idle-at-base-weight short-circuit
   * (observed 2026-05-13 hardware).** If the cable is already mechanically
   * loaded at the target weight when the trigger is written (e.g. the user
   * called `exitGuidedLoad` without unloading, or `set_end` left residual
   * tension), the firmware skips the countdown ceremony and reports
   * `phase: 'armed' → 'active'` in well under a second. The polled state
   * machine surfaces this faithfully, but the visible end-user ceremony
   * (audible countdown, ramped engage) is lost. Workaround: call
   * {@link unloadDevice} before `startGuidedLoad` to drive the cable to a
   * mechanically-unloaded state via `Workout.STOP`. The MCP layer's
   * `device.start_guided_load` does this by default (see `skipUnload`).
   *
   * **Concurrency.** Throws if a guided-load flow is already in progress —
   * call {@link exitGuidedLoad} first.
   *
   * @experimental — the polling window is 18s at a 500ms cadence. The status
   * enum and the countdown's milliseconds-vs-seconds interpretation are not
   * yet validated end-to-end.
   *
   * @param opts Guided-load options.
   */
  async startGuidedLoad(opts: GuidedLoadOptions): Promise<void> {
    this.ensureConnected();
    if (this._guidedLoadActive) {
      throw new CommandError(
        'Guided-load already in progress; call exitGuidedLoad() before starting a new flow.',
        'startGuidedLoad'
      );
    }

    const pollIntervalMs = opts.pollIntervalMs ?? 500;
    const pollDurationMs = opts.pollDurationMs ?? 18000;

    // Phase 6: capture the target weight so GuidedLoadStateEvent.weightLbs
    // can carry it through every state transition.
    this._guidedLoadTargetWeightLbs = opts.targetWeightLbs;

    // Step 1: write the target weight. `setWeight` already
    // validates against the available-weights table; out-of-range values
    // surface as `InvalidSettingError` before any trigger is written.
    await this.setWeight(opts.targetWeightLbs);

    // Step 2: write the direct-load trigger frame.
    try {
      await this.writeFrame(buildGuidedLoadTriggerFrame());
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to write guided-load trigger: ${this.getErrorMessage(e)}`,
        'startGuidedLoad'
      );
    }

    // Transition out of 'idle' immediately so observers see the armed
    // state even if the first poll response is delayed.
    this._guidedLoadActive = true;
    this.updateGuidedLoadState({ phase: 'armed' });

    // Step 3: arm the polling loop. The first read fires after one
    // interval — callers may also `await client.exitGuidedLoad()` to
    // bail out before the window closes.
    this.guidedLoadPollTimer = setInterval(() => {
      this.pollGuidedLoadStatus().catch((e) => {
        console.warn('[VoltraClient] guided-load poll error:', e);
      });
    }, pollIntervalMs);

    this.guidedLoadEndTimer = setTimeout(() => {
      this.stopGuidedLoadPolling();
      // If we never reached ACTIVE, surface 'timeout' so callers can
      // distinguish a clean exit from a window-close-without-engage.
      if (this._guidedLoadState.phase !== 'active' && this._guidedLoadState.phase !== 'exited') {
        this.updateGuidedLoadState({ phase: 'timeout' });
      }
      this._guidedLoadActive = false;
    }, pollDurationMs);
  }

  /**
   * Exit the guided-load flow cleanly by returning the device to a
   * strength-ready state. Stops the poll loop and transitions state to
   * `'exited'`.
   *
   * @experimental — see {@link startGuidedLoad}.
   */
  async exitGuidedLoad(): Promise<void> {
    this.ensureConnected();
    this.stopGuidedLoadPolling();

    try {
      await this.writeFrame(buildGuidedLoadExitFrame());
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(
        `Failed to exit guided-load: ${this.getErrorMessage(e)}`,
        'exitGuidedLoad'
      );
    }

    this._guidedLoadActive = false;
    this.updateGuidedLoadState({ phase: 'exited' });
  }

  /**
   * Subscribe to guided-load state changes. The listener fires on every
   * decoded poll response (with the latest known field values) AND on
   * synthesized phase transitions (`'armed'`, `'timeout'`, `'exited'`).
   *
   * @experimental — see {@link startGuidedLoad}.
   * @param listener Guided-load state listener
   * @returns Unsubscribe function
   */
  onGuidedLoadState(listener: GuidedLoadStateListener): () => void {
    this.guidedLoadStateListeners.add(listener);
    return () => this.guidedLoadStateListeners.delete(listener);
  }

  // ===========================================================================
  // Recording
  // ===========================================================================

  /**
   * Prepare for recording — sends `Workout.SETUP` so the device is staged
   * to engage the motor on the next {@link startRecording} call.
   *
   * **SDK-01.13:** the `Workout.PREPARE` write was removed. It is a
   * single-param write setting the workout state to WeightTraining
   * and touches no other register — functionally
   * `setMode(WeightTraining)`. Running it before GO silently reset the
   * caller's selected fitness mode: Band survived (its `band_max_force`
   * register is independent) but Damper/Isokinetic were clobbered back to
   * WeightTraining because their coefficient registers only take effect
   * while the workout state names that mode. The selected mode is
   * already written by
   * {@link setMode} before recording, so PREPARE was redundant for WT and
   * harmful for every other mode. Hardware-confirmed 2026-07-07 bench:
   * `setMode(Damper) → SETUP → GO` with PREPARE omitted holds damper-active
   * and delivers real velocity-scaled force.
   *
   * **Internal cadence.** One BLE write (`Workout.SETUP`, a config/read
   * frame) followed by a 300ms `delay()` so the device settles before GO.
   * `_recordingState` walks `idle → preparing → ready`; on failure it resets
   * to `idle`. Calling this when already `'ready'` is allowed and re-runs
   * the cycle.
   *
   * Call this before starting a set to keep `startRecording()` snappy — if
   * recording starts cold, `startRecording` internally invokes
   * `prepareRecording` first and absorbs the delay there instead.
   */
  async prepareRecording(): Promise<void> {
    this.ensureConnected();

    try {
      this.setRecordingState('preparing');

      await this.writeFrame(Workout.SETUP);
      await delay(300);

      this.setRecordingState('ready');
    } catch (e) {
      this.setRecordingState('idle');
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(`Failed to prepare: ${this.getErrorMessage(e)}`, 'prepareRecording');
    }
  }

  /**
   * Start recording — write `Workout.GO` to engage the motor.
   *
   * **Conditional cascade.** If `_recordingState` is not `'ready'`, this
   * invokes {@link prepareRecording} first (SETUP + 300ms), so the
   * worst-case call site cost is 2 writes + 300ms of cumulative sleeps. If
   * `prepareRecording` was already awaited and `_recordingState` is
   * `'ready'`, this is a single `Workout.GO` write.
   *
   * Transitions `_recordingState` to `'active'` on the successful write and
   * leaves {@link motorState} `'pending'` until the device reports. Unlike the
   * stop primitives this does not wait — a set start blocking on a report
   * would be worse than an unconfirmed engage.
   *
   * Pair with {@link stopRecording} (or {@link endSet}) to release the motor.
   */
  async startRecording(): Promise<void> {
    this.ensureConnected();

    // Prepare if not ready
    if (this._recordingState !== 'ready') {
      await this.prepareRecording();
    }

    try {
      await this.writeFrame(Workout.GO);
      // Engaging is not confirmed here: a set start must not block on a
      // device report. The next report resolves `motorState` from 'pending'.
      this._motorState = 'pending';
      this.setRecordingState('active');
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(`Failed to start: ${this.getErrorMessage(e)}`, 'startRecording');
    }
  }

  /**
   * Stop recording (disengage motor and exit workout mode).
   *
   * **VW-402: a stop the device did not confirm is not a stop.** The write
   * failing throws instead of being swallowed, and the recording state
   * reaches `'idle'` only once the device reports the release. Without that
   * report the state stays `'stopping'` and {@link motorState} is
   * `'unknown'`, which is a retryable state rather than a false all-clear.
   */
  async stopRecording(): Promise<void> {
    if (this._recordingState === 'idle') {
      return;
    }
    this.ensureConnected();

    this.setRecordingState('stopping');
    const state = await this.writeMotorCommand(Workout.STOP, 'released', 'stopRecording');
    if (state === 'unloaded') {
      this.setRecordingState('idle');
    }
  }

  /**
   * End the current set but stay in workout mode.
   * Use this between sets when there are more sets to do.
   */
  async endSet(): Promise<void> {
    if (this._recordingState !== 'active') {
      return;
    }

    const state = await this.writeMotorCommand(Workout.STOP, 'released', 'endSet');
    if (state === 'unloaded') {
      this.setRecordingState('ready');
    }
  }

  // ===========================================================================
  // Event Subscriptions
  // ===========================================================================

  /**
   * Subscribe to client events.
   *
   * @param listener Event listener
   * @returns Unsubscribe function
   */
  subscribe(listener: VoltraClientEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Subscribe to telemetry frames.
   * Shorthand for subscribing to 'frame' events.
   *
   * @param listener Frame listener
   * @returns Unsubscribe function
   */
  onFrame(listener: FrameListener): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  /**
   * Subscribe to raw BLE notifications BEFORE decode. Fires for every
   * inbound notification — typed frames, vendor frames, async-updates,
   * and frames the decoder cannot classify (returns `'unknown'`).
   *
   * Diagnostic / capture surface: byte-level work (frame reconnaissance,
   * bootstrap parity, capture-replay regression). Consumers needing typed
   * events should use the typed listeners (`onFrame`, `onPerRep`, etc.).
   *
   * Added 0.6.2.
   *
   * @deprecated Use {@link onRawFrameEvent} for the wrapper shape with
   *   `seq` + `ts`. The bare-value listener will continue to fire.
   * @param listener Raw frame listener
   * @returns Unsubscribe function
   */
  onRawFrame(listener: RawFrameListener): () => void {
    this.rawFrameListeners.add(listener);
    return () => this.rawFrameListeners.delete(listener);
  }

  /**
   * Phase 6 wrapper variant of {@link onRawFrame}. Fires the same payload
   * but wrapped as a {@link RawFrameEvent} carrying a per-connection
   * monotonic `seq` and an ISO `ts`.
   *
   * @param listener Raw-frame wrapper listener
   * @returns Unsubscribe function
   */
  onRawFrameEvent(listener: RawFrameEventListener): () => void {
    this.rawFrameEventListeners.add(listener);
    return () => this.rawFrameEventListeners.delete(listener);
  }

  /**
   * Subscribe to connection state changes.
   *
   * @param listener State listener
   * @returns Unsubscribe function
   */
  onConnectionStateChange(listener: (state: VoltraConnectionState) => void): () => void {
    const wrappedListener: VoltraClientEventListener = (event) => {
      if (event.type === 'connectionStateChanged') {
        listener(event.state);
      }
    };
    this.listeners.add(wrappedListener);
    return () => this.listeners.delete(wrappedListener);
  }

  /**
   * Subscribe to typed `perRep` frame events. Fires twice per rep —
   * pull start (motionPhase 1) and return start (motionPhase 2).
   *
   * Replaces the 0.5.0 `onRepBoundary` listener (removed in 0.6.0).
   *
   * @param listener perRep listener
   * @returns Unsubscribe function
   */
  onPerRep(listener: PerRepListener): () => void {
    this.perRepListeners.add(listener);
    return () => this.perRepListeners.delete(listener);
  }

  /**
   * Subscribe to typed end-of-set `summary` frame events. Fires once at
   * end-of-set.
   *
   * Each `schemaVersion` (1=weight, 2=band, 3=damper, 4=isokinetic) carries
   * a different mode-specific aggregate field map — only
   * the universal `setCounter` / `repCount` fields are decoded. Consume
   * `event.raw` for fields beyond those two.
   *
   * @param listener summary listener
   * @returns Unsubscribe function
   */
  onSummary(listener: SummaryListener): () => void {
    this.summaryListeners.add(listener);
    return () => this.summaryListeners.delete(listener);
  }

  /**
   * Subscribe to typed set-summary frame events. The device emits one of
   * these per set in WT/RB/Damper modes after all reps complete, with the
   * final `repCount` and the set's pull moving time baked in. This is the canonical
   * per-set close marker — `onSummary` is workout-end / post-STOP only and
   * may not fire at all in some modes.
   *
   * Renamed from `onPreSummary` in 0.9.0 — the legacy name + "fires before
   * final rep" docstring were misnomers; the frame fires post-final-rep.
   *
   * @param listener setSummary listener
   * @returns Unsubscribe function
   */
  onSetSummary(listener: SetSummaryListener): () => void {
    this.setSummaryListeners.add(listener);
    return () => this.setSummaryListeners.delete(listener);
  }

  /**
   * Subscribe to typed `inProgress` heartbeat events. Fires ~1 Hz during
   * active sets — use sparingly in latency-sensitive code paths.
   *
   * Replaces the 0.5.0 `onSetBoundary` listener (removed in 0.6.0).
   *
   * @param listener inProgress listener
   * @returns Unsubscribe function
   */
  onInProgress(listener: InProgressListener): () => void {
    this.inProgressListeners.add(listener);
    return () => this.inProgressListeners.delete(listener);
  }

  /**
   * Subscribe to mode confirmation events.
   * Called when the device confirms a training mode change.
   *
   * @deprecated Use {@link onModeChangeEvent} for the wrapper shape with
   *   `from` / `to` / `seq` / `ts`. The bare-value listener will continue
   *   to fire.
   * @param listener Mode confirmed listener
   * @returns Unsubscribe function
   */
  onModeConfirmed(listener: ModeConfirmedListener): () => void {
    this.modeConfirmedListeners.add(listener);
    return () => this.modeConfirmedListeners.delete(listener);
  }

  /**
   * Phase 6 wrapper variant of {@link onModeConfirmed}. Fires a
   * {@link ModeChangeEvent} carrying both the previous mode (`from`) and
   * the newly-confirmed mode (`to`), plus `seq` + `ts`. `from` is `null`
   * on the first observation post-connect.
   *
   * @param listener Mode-change wrapper listener
   * @returns Unsubscribe function
   */
  onModeChangeEvent(listener: ModeChangeEventListener): () => void {
    this.modeChangeEventListeners.add(listener);
    return () => this.modeChangeEventListeners.delete(listener);
  }

  /**
   * Phase 6: subscribe to mode-revert detection events. Fires when the
   * device confirms a different training mode than the SDK last requested
   * via {@link setMode}, within a 2-second confirmation window. Lifts the
   * Bug 22 mode-revert latch from the MCP bridge into the SDK.
   *
   * @param listener Mode-revert listener
   * @returns Unsubscribe function
   */
  onModeRevertEvent(listener: ModeRevertEventListener): () => void {
    this.modeRevertEventListeners.add(listener);
    return () => this.modeRevertEventListeners.delete(listener);
  }

  /**
   * Subscribe to settings update events.
   * Called when the device reports its current settings.
   *
   * **0.6.2 bootstrap replay**: if a settings cascade has already been
   * received before this listener attaches (the common case for consumers
   * who attach listeners after `manager.connect()` resolves — bootstrap
   * fires inside `connect()`), the most recent cascade is replayed
   * synchronously. Each listener attach gets at most one replay event.
   *
   * @param listener Settings update listener
   * @returns Unsubscribe function
   */
  onSettingsUpdate(listener: SettingsUpdateListener): () => void {
    this.settingsUpdateListeners.add(listener);
    if (this._lastDeviceSettings !== null) {
      listener(this._lastDeviceSettings);
    }
    return () => this.settingsUpdateListeners.delete(listener);
  }

  /**
   * Subscribe to state-dump events.
   *
   * The payload exposes fields that the legacy `settings_update` decode does
   * NOT surface — chains-active flag, fitness-assist toggle, chain target
   * weight in tenths of pounds. Use this listener to react to assist-mode
   * transitions (Bug 26) and chain-engagement state changes.
   *
   * `event.assist` says whether fitness assist is on, or `'unknown'` when
   * the protocol data does not classify the reported value. The raw
   * `assistMode` byte is kept for compatibility.
   *
   * @param listener State-dump listener
   * @returns Unsubscribe function
   */
  onStateDump(listener: StateDumpListener): () => void {
    this.stateDumpListeners.add(listener);
    return () => this.stateDumpListeners.delete(listener);
  }

  /**
   * Subscribe to battery update events.
   * Called when the device reports its battery level.
   *
   * @deprecated Use {@link onBatteryUpdateEvent} for the wrapper shape with
   *   `seq` + `ts`. The bare-value listener will continue to fire.
   * @param listener Battery update listener
   * @returns Unsubscribe function
   */
  onBatteryUpdate(listener: BatteryUpdateListener): () => void {
    this.batteryUpdateListeners.add(listener);
    return () => this.batteryUpdateListeners.delete(listener);
  }

  /**
   * Phase 6 wrapper variant of {@link onBatteryUpdate}. Fires a
   * {@link BatteryUpdateEvent} carrying `level` + `seq` + `ts`.
   *
   * @param listener Battery-update wrapper listener
   * @returns Unsubscribe function
   */
  onBatteryUpdateEvent(listener: BatteryUpdateEventListener): () => void {
    this.batteryUpdateEventListeners.add(listener);
    return () => this.batteryUpdateEventListeners.delete(listener);
  }

  /**
   * Phase 6: subscribe to connection-state transitions wrapped as
   * {@link ConnectionStateChangeEvent}. Fires on every internal state
   * transition (`disconnected → connecting → authenticating → connected`
   * + reverse) — supersedes {@link onConnectionStateChange}, which only
   * sees the `to` state.
   *
   * @param listener Connection-state-change wrapper listener
   * @returns Unsubscribe function
   */
  onConnectionStateChangeEvent(listener: ConnectionStateChangeEventListener): () => void {
    this.connectionStateChangeEventListeners.add(listener);
    return () => this.connectionStateChangeEventListeners.delete(listener);
  }

  /**
   * Phase 6: subscribe to involuntary disconnects ({@link ConnectionLossEvent}).
   * Fires only on unexpected losses (gatt disconnect, write failure during
   * a connected session) — voluntary `client.disconnect()` does NOT trigger
   * this event. The event carries `lastKnownSettings` + `ts`
   * so consumers can drop their own staleness machinery.
   *
   * @param listener Connection-loss listener
   * @returns Unsubscribe function
   */
  onConnectionLossEvent(listener: ConnectionLossEventListener): () => void {
    this.connectionLossEventListeners.add(listener);
    return () => this.connectionLossEventListeners.delete(listener);
  }

  /**
   * Phase 6 wrapper variant of {@link onGuidedLoadState}. Fires a
   * {@link GuidedLoadStateEvent} carrying the new phase, the target weight
   * passed to {@link startGuidedLoad}, and `seq` + `ts`.
   *
   * @experimental — see {@link startGuidedLoad}.
   * @param listener Guided-load-state wrapper listener
   * @returns Unsubscribe function
   */
  onGuidedLoadStateEvent(listener: GuidedLoadStateEventListener): () => void {
    this.guidedLoadStateEventListeners.add(listener);
    return () => this.guidedLoadStateEventListeners.delete(listener);
  }

  // ===========================================================================
  // Lifecycle
  // ===========================================================================

  /**
   * Dispose of the client and release all resources.
   * After calling dispose(), the client cannot be used.
   */
  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.disposed = true;

    // Disconnect if connected
    if (this.isConnected) {
      this.disconnect().catch(() => {});
    }

    // Clear all listeners
    this.listeners.clear();
    this.frameListeners.clear();
    this.rawFrameListeners.clear();
    this.perRepListeners.clear();
    this.summaryListeners.clear();
    this.setSummaryListeners.clear();
    this.inProgressListeners.clear();
    this.modeConfirmedListeners.clear();
    this.settingsUpdateListeners.clear();
    this.stateDumpListeners.clear();
    this.batteryUpdateListeners.clear();
    this.guidedLoadStateListeners.clear();
    // Phase 6 wrapper listeners
    this.batteryUpdateEventListeners.clear();
    this.rawFrameEventListeners.clear();
    this.modeChangeEventListeners.clear();
    this.connectionStateChangeEventListeners.clear();
    this.connectionLossEventListeners.clear();
    this.guidedLoadStateEventListeners.clear();
    this.modeRevertEventListeners.clear();

    // Stop any in-flight guided-load polling
    this.stopGuidedLoadPolling();
    this._guidedLoadActive = false;

    // Cleanup
    this.cleanup();

    // Release peripheral-bridge subscriptions when applicable. The
    // bridge's `dispose()` is idempotent.
    this.peripheralBridge?.dispose();
    this.peripheralBridge = null;
  }

  // ===========================================================================
  // Private Methods
  // ===========================================================================

  private async authenticate(): Promise<void> {
    try {
      await this.adapter!.write(Auth.DEVICE_ID);
      await delay(Timing.AUTH_TIMEOUT_MS);
    } catch (e) {
      throw new AuthenticationError(`Authentication failed: ${this.getErrorMessage(e)}`);
    }
  }

  private async initialize(): Promise<void> {
    try {
      for (const cmd of Init.SEQUENCE) {
        await this.adapter!.write(cmd);
        await delay(Timing.INIT_COMMAND_DELAY_MS);
      }
    } catch (e) {
      throw new ConnectionError(`Initialization failed: ${this.getErrorMessage(e)}`);
    }
  }

  private setupNotificationHandler(): void {
    if (!this.adapter) return;

    const handler = createNotificationHandler({
      onRawFrame: (data) => {
        this.rawFrameListeners.forEach((listener) => listener(data));
        this.notifyRawFrameEvent(data);
      },
      onFrame: (frame) => {
        this.emit({ type: 'frame', frame });
        this.frameListeners.forEach((listener) => listener(frame));
      },
      onPerRep: (event) => {
        this.emit({ type: 'perRep', event });
        this.perRepListeners.forEach((listener) => listener(event));
      },
      onSummary: (event) => {
        this.emit({ type: 'summary', event });
        this.summaryListeners.forEach((listener) => listener(event));
      },
      onSetSummary: (event) => {
        this.emit({ type: 'setSummary', event });
        this.setSummaryListeners.forEach((listener) => listener(event));
      },
      onInProgress: (event) => {
        this.emit({ type: 'inProgress', event });
        this.inProgressListeners.forEach((listener) => listener(event));
      },
      onModeConfirmed: (mode) => {
        this.emit({ type: 'modeConfirmed', mode });
        this.modeConfirmedListeners.forEach((listener) => listener(mode));
        this.notifyModeChangeEvent(mode);
      },
      onSettingsUpdate: (settings) => {
        // Cache for bootstrap replay (see onSettingsUpdate registration).
        this._lastDeviceSettings = settings;
        this.emit({ type: 'settingsUpdate', settings });
        this.settingsUpdateListeners.forEach((listener) => listener(settings));
        this.syncSettingsFromDevice(settings);
      },
      onStateDump: (event) => {
        this.emit({ type: 'stateDump', event });
        this.stateDumpListeners.forEach((listener) => listener(event));
      },
      onBatteryUpdate: (battery) => {
        this.emit({ type: 'batteryUpdate', battery });
        this.batteryUpdateListeners.forEach((listener) => listener(battery));
        this.notifyBatteryUpdateEvent(battery);
      },
      onConnectionAcceptance: (accepted, status) => {
        this.handleAcceptanceReport(accepted, status);
      },
    });

    const baseUnsub = this.adapter.onNotification(handler);

    // Side-channel: the multi-param / settings_update notifications can
    // carry guided-load status registers too. We hook a second listener so
    // the main decoder remains untouched and guided-load decoding can be
    // skipped entirely when the flow is inactive.
    const guidedLoadUnsub = this.adapter.onNotification((data) => {
      if (!this._guidedLoadActive) return;
      const fields = decodeGuidedLoadStatus(data);
      if (fields !== null) {
        this.applyGuidedLoadStatusFields(fields);
      }
    });

    this.notificationUnsubscribe = () => {
      baseUnsub();
      guidedLoadUnsub();
    };
  }

  // ===========================================================================
  // Guided-load private helpers
  // ===========================================================================

  /**
   * Write the 4-paramID read frame so the device responds via a multi-param
   * notification. The notification decoder fills in `_guidedLoadState`.
   */
  private async pollGuidedLoadStatus(): Promise<void> {
    if (!this.adapter || !this._guidedLoadActive) return;
    try {
      await this.adapter.write(buildGuidedLoadStatusReadFrame());
    } catch (e) {
      // Swallow — the polling loop fires every 500ms; one failed write
      // shouldn't terminate the flow. Log via console.warn (mirrors
      // existing setter error policy).
      console.warn('[VoltraClient] guided-load poll write failed:', e);
    }
  }

  /**
   * Apply a partial-fields update (any of the 4 status registers + the
   * fitness-mode raw value) to the cached guided-load state. Phase is
   * derived from `fitnessModeRaw` + `countdownMs` per the state machine
   * documented in `types.ts`.
   */
  private applyGuidedLoadStatusFields(fields: GuidedLoadStatusFields): void {
    const next: GuidedLoadState = { ...this._guidedLoadState };

    if (fields.fitnessModeRaw !== undefined) {
      next.fitnessModeRaw = fields.fitnessModeRaw;
    }
    if (fields.countdownMs !== undefined) {
      next.countdownRemainingMs = fields.countdownMs;
    }

    // Phase resolution rules:
    //  * ACTIVE mode → 'active' (engaged at target). Stop polling.
    //  * ARMED mode + countdownMs > 0 → 'countdown' (armed, ticking).
    //  * ARMED mode + no countdown info → 'armed'.
    //  * primaryStatus signals the arm bit; without a fitness-mode
    //    register echo we fall back to it for state inference.
    const mode = next.fitnessModeRaw;
    const cd = next.countdownRemainingMs;

    if (mode === GUIDED_LOAD_MODE_ACTIVE) {
      next.phase = 'active';
    } else if (mode === GUIDED_LOAD_MODE_ARMED) {
      if (cd !== null && cd > 0) {
        next.phase = 'countdown';
      } else if (cd === 0) {
        // Countdown elapsed but mode hasn't flipped yet — mid-engage
        next.phase = 'engaging';
      } else {
        next.phase = 'armed';
      }
    } else if (cd !== null && cd > 0) {
      // No mode echo yet but countdown is ticking → user must be pulling.
      next.phase = 'countdown';
    } else if (
      fields.primaryStatus !== undefined &&
      fields.primaryStatus !== 0 &&
      this._guidedLoadState.phase === 'idle'
    ) {
      // Bootstrap case: status arrived before our local 'armed' synthesis.
      next.phase = 'armed';
    }

    this.updateGuidedLoadState(next, /* preserveDerived */ true);

    // Auto-stop polling once we observe ACTIVE — there are no further
    // transitions to chase, and the device will continue rep telemetry
    // until the user disengages.
    if (next.phase === 'active') {
      this.stopGuidedLoadPolling();
      this._guidedLoadActive = false;
    }
  }

  /** Update the cached state and notify listeners. */
  private updateGuidedLoadState(partial: Partial<GuidedLoadState>, preserveDerived = false): void {
    const next: GuidedLoadState = preserveDerived
      ? (partial as GuidedLoadState)
      : {
          ...this._guidedLoadState,
          ...partial,
        };

    // Reference-equality skip: if nothing changed, don't notify.
    const prev = this._guidedLoadState;
    if (
      next.phase === prev.phase &&
      next.countdownRemainingMs === prev.countdownRemainingMs &&
      next.fitnessModeRaw === prev.fitnessModeRaw
    ) {
      return;
    }

    this._guidedLoadState = next;
    this.emit({ type: 'guidedLoadState', state: { ...next } });
    this.guidedLoadStateListeners.forEach((listener) => {
      try {
        listener({ ...next });
      } catch (e) {
        console.error('[VoltraClient] guided-load listener error:', e);
      }
    });
    this.notifyGuidedLoadStateEvent(next);
  }

  /** Cancel the guided-load poll + end timers. Idempotent. */
  private stopGuidedLoadPolling(): void {
    if (this.guidedLoadPollTimer !== null) {
      clearInterval(this.guidedLoadPollTimer);
      this.guidedLoadPollTimer = null;
    }
    if (this.guidedLoadEndTimer !== null) {
      clearTimeout(this.guidedLoadEndTimer);
      this.guidedLoadEndTimer = null;
    }
  }

  private setupDisconnectHandler(): void {
    if (!this.adapter) return;

    const disconnectUnsub = setupDisconnectMonitor(
      this.adapter,
      this.options,
      () => this._connectionState === 'connected',
      () => this.handleUnexpectedDisconnect()
    );

    // Chain with existing notification unsubscribe for cleanup
    if (disconnectUnsub) {
      const originalUnsubscribe = this.notificationUnsubscribe;
      this.notificationUnsubscribe = () => {
        originalUnsubscribe?.();
        disconnectUnsub();
      };
    }
  }

  private async handleUnexpectedDisconnect(): Promise<void> {
    // A voluntary `disconnect()` flips the adapter state itself, which
    // routes back here through the always-on disconnect monitor. That path
    // must NOT reconnect (the caller asked to disconnect) and must NOT emit
    // a second `'disconnected'` — `disconnect()` owns the teardown, the
    // single bare emit, and (by design) the suppressed loss-event. Bail out
    // and let it finish.
    if (this._voluntaryDisconnectInFlight) {
      return;
    }

    const deviceId = this._connectedDeviceId ?? 'unknown';
    const deviceName = this._connectedDeviceName ?? 'unknown';
    const lastSettings = this._lastDeviceSettings;

    if (!this.options.autoReconnect || !this._lastConnectedDevice) {
      this.cleanup();
      this.setConnectionState('disconnected');
      // Fire wrapper notification BEFORE the bare emit — see flipToDisconnected
      // for the manager-auto-dispose ordering hazard.
      this.notifyConnectionLossEvent(deviceId, deviceName, 'gatt_disconnect', lastSettings);
      this.emit({ type: 'disconnected', deviceId });
      return;
    }

    this._isReconnecting = true;
    this._reconnectAttempt = 0;

    const lastDevice = this._lastConnectedDevice;

    // The link is dead, but the unexpected drop never flipped our state off
    // `'connected'`. `connect()` guards its entry with an ALREADY_CONNECTED
    // check, so without a clean-start teardown here every reconnect attempt
    // would throw and fail silently (3× 'reconnecting' → give up). Tear down
    // the dead connection and flip to `'disconnected'` — the same clean-start
    // the non-reconnect branch performs — but WITHOUT the bare `'disconnected'`
    // emit (we are reconnecting, not disconnecting).
    this.cleanup();
    this.setConnectionState('disconnected');

    const result = await attemptReconnect(this.options, {
      onReconnecting: (attempt, maxAttempts) => {
        this._reconnectAttempt = attempt;
        this.emit({ type: 'reconnecting', attempt, maxAttempts });
      },
      reconnect: () => this.connect(lastDevice),
      onReconnectFailed: () => {
        this.cleanup();
        this.setConnectionState('disconnected');
        // Fire wrapper notification BEFORE the bare emit — see
        // flipToDisconnected for the manager-auto-dispose ordering hazard.
        this.notifyConnectionLossEvent(deviceId, deviceName, 'gatt_disconnect', lastSettings);
        this.emit({ type: 'disconnected', deviceId: this._connectedDeviceId ?? 'unknown' });
      },
    });

    this._isReconnecting = result.isReconnecting;
  }

  private cleanup(): void {
    this.notificationUnsubscribe?.();
    this.notificationUnsubscribe = null;
    this._connectedDeviceId = null;
    this._connectedDeviceName = null;
    // `_settings` is deliberately not reset here: it is last-known values,
    // and since VW-402 it is plainly separate from `confirmedSettings`, which
    // does reset. Keeping it gives `state` callers stable values across the
    // brief reconnect window without anyone mistaking them for current.
    this._recordingState = 'idle';
    // VW-402: confirmation belongs to a connection. Requested and confirmed
    // values, and the motor state, all reset; `_settings` deliberately does
    // not, so last-known values stay available and plainly separate from what
    // this connection has confirmed.
    this._requestedSettings = {};
    this._confirmedSettings = {};
    this._motorState = 'unknown';
    this._lastMotorReport = null;
    this._motorReportGeneration = 0;
    this._coreStateConfirmed = false;
    this.acceptanceWaiter = null;
    this.pendingAcceptance = null;
    for (const waiter of [...this.motorReportWaiters]) {
      waiter.abort();
    }
    // <Bug-22>
    this.endRow();
    // </Bug-22>
    // Drop any in-flight guided-load polling on disconnect — the device
    // is gone and the registers can no longer be read.
    this.stopGuidedLoadPolling();
    this._guidedLoadActive = false;
    // Drop the bootstrap-replay cache: a stale cascade from a different
    // connection should not leak into a subsequent listener attach.
    this._lastDeviceSettings = null;
  }

  private setConnectionState(state: VoltraConnectionState): void {
    const previous = this._connectionState;
    if (!isValidVoltraTransition(previous, state)) {
      console.warn(`[VoltraClient] Invalid state transition: ${previous} -> ${state}`);
    }
    this._connectionState = state;
    this.emit({ type: 'connectionStateChanged', state });
    this.notifyConnectionStateChangeEvent(previous, state);
  }

  private setRecordingState(state: VoltraRecordingState): void {
    this._recordingState = state;
    this.emit({ type: 'recordingStateChanged', state });
  }

  private emit(event: VoltraClientEvent): void {
    this.listeners.forEach((listener) => {
      try {
        listener(event);
      } catch (e) {
        console.error('[VoltraClient] Event listener error:', e);
      }
    });
  }

  private ensureNotDisposed(): void {
    if (this.disposed) {
      throw new Error('Client has been disposed');
    }
  }

  private ensureAdapter(): void {
    if (!this.adapter) {
      throw new Error(
        'No adapter configured. Call setAdapter() or provide adapter in constructor.'
      );
    }
  }

  private ensureConnected(): void {
    this.ensureNotDisposed();
    if (!this.isConnected) {
      throw new NotConnectedError();
    }
    // Bug 30: the client's tracked `_connectionState` and the adapter's
    // write-channel handle are independent. After `gattserverdisconnected`
    // (or equivalent on native), the adapter nulls its write characteristic
    // but the client is unaware unless `autoReconnect=true`. Cross-check the
    // adapter so a setter call against a half-dead link reports the correct
    // disconnect rather than hanging on an opaque write rejection.
    if (this.adapter && !this.adapter.isLinkAlive()) {
      this.flipToDisconnected();
      throw new ConnectionError(
        'BLE link lost — adapter write channel is no longer alive',
        ErrorCode.CONNECTION_LOST
      );
    }
  }

  /**
   * Write a frame and treat any rejection as proof the BLE link is
   * functionally dead. Bug 30 follow-up: the 0.7.2 `isLinkAlive()` check in
   * `ensureConnected()` catches adapter-level state splits BEFORE a write,
   * but a writeChar handle can also exist while the underlying GATT write
   * pipe is jammed (supervision-timeout-adjacent or MTU-window collapse).
   * In that state `isLinkAlive()` still reports alive, the adapter throws
   * `Write failed`, and the SDK previously surfaced an opaque
   * `CommandError`. A write failure means the consumer must reconnect — retrying the same
   * setter is futile. Flip state to `'disconnected'`, fire the disconnect
   * listener path, and rethrow as `CONNECTION_LOST` so the next setter
   * call hits `ensureConnected()` and bails out immediately.
   */
  private async writeFrame(data: Uint8Array): Promise<void> {
    try {
      await this.adapter!.write(data);
    } catch (e) {
      this.flipToDisconnected();
      const cause = e instanceof Error ? e : undefined;
      throw new ConnectionError(
        `BLE write failed — link is functionally dead, reconnect required: ${this.getErrorMessage(e)}`,
        ErrorCode.CONNECTION_LOST,
        cause
      );
    }
  }

  /**
   * Tear down per-connection state, mark the client disconnected, and emit
   * the `'disconnected'` event. Shared by `ensureConnected()` (link-dead
   * pre-check) and `writeFrame()` (write-failed post-check) so both paths
   * reach the same observable end-state.
   *
   * The optional `reason` propagates into the Phase 6
   * {@link ConnectionLossEvent} so consumers can distinguish a write-side
   * failure from an adapter-side disconnect callback.
   */
  private flipToDisconnected(reason: string = 'write_failure'): void {
    const deviceId = this._connectedDeviceId ?? 'unknown';
    const deviceName = this._connectedDeviceName ?? 'unknown';
    const lastSettings = this._lastDeviceSettings;
    this.cleanup();
    this.setConnectionState('disconnected');
    // Fire the Phase 6 wrapper notification BEFORE the bare 'disconnected'
    // emit. VoltraManager.handleClientEvent listens to the bare emit and
    // synchronously calls client.dispose(), which clears all wrapper
    // listeners — so any wrapper fire after the emit is a silent no-op.
    this.notifyConnectionLossEvent(deviceId, deviceName, reason, lastSettings);
    this.emit({ type: 'disconnected', deviceId });
  }

  private wrapError(e: unknown, context: string): Error {
    // A typed SDK error already says what went wrong; re-wrapping hides it in `cause`.
    if (e instanceof VoltraSDKError) return e;
    if (e instanceof Error) {
      if (e.message.includes('timeout')) {
        return new TimeoutError(`${context}: ${e.message}`, Timing.AUTH_TIMEOUT_MS, e);
      }
      if (e.message.includes('auth')) {
        return new AuthenticationError(`${context}: ${e.message}`, ErrorCode.AUTH_FAILED, e);
      }
      return new ConnectionError(`${context}: ${e.message}`, ErrorCode.CONNECTION_FAILED, e);
    }
    return new ConnectionError(`${context}: ${String(e)}`);
  }

  private getErrorMessage(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  // ===========================================================================
  // Phase 6 wrapper helpers
  // ===========================================================================

  /** Mint the next per-connection seq number. */
  private nextSeq(): number {
    return ++this._eventSeq;
  }

  /** Current wall-clock timestamp in ms since epoch for envelope `ts` fields. */
  private nowMs(): number {
    return Date.now();
  }

  private notifyBatteryUpdateEvent(level: number): void {
    if (this.batteryUpdateEventListeners.size === 0) return;
    const payload: BatteryUpdate = { level };
    const event: BatteryUpdateEvent = { seq: this.nextSeq(), ts: this.nowMs(), payload };
    this.batteryUpdateEventListeners.forEach((listener) => {
      try {
        listener(event);
      } catch (e) {
        console.error('[VoltraClient] battery wrapper listener error:', e);
      }
    });
  }

  private notifyRawFrameEvent(bytes: Uint8Array): void {
    if (this.rawFrameEventListeners.size === 0) return;
    const payload: RawFrame = { bytes };
    const event: RawFrameEvent = { seq: this.nextSeq(), ts: this.nowMs(), payload };
    this.rawFrameEventListeners.forEach((listener) => {
      try {
        listener(event);
      } catch (e) {
        console.error('[VoltraClient] raw-frame wrapper listener error:', e);
      }
    });
  }

  private notifyModeChangeEvent(mode: TrainingMode): void {
    const previous = this._lastConfirmedMode;
    this._lastConfirmedMode = mode;

    // Mode-revert detection runs BEFORE listener notification so consumers
    // attached only to onModeRevertEvent see the revert immediately.
    this.detectModeRevert(previous, mode);

    if (this.modeChangeEventListeners.size === 0) return;
    const payload: ModeChange = { from: previous, to: mode };
    const event: ModeChangeEvent = { seq: this.nextSeq(), ts: this.nowMs(), payload };
    this.modeChangeEventListeners.forEach((listener) => {
      try {
        listener(event);
      } catch (e) {
        console.error('[VoltraClient] mode-change wrapper listener error:', e);
      }
    });
  }

  private detectModeRevert(previous: TrainingMode | null, to: TrainingMode): void {
    const expected = this._expectedMode;
    if (expected === null) return;

    // Window-expired: clear the latch silently. The device's spontaneous
    // mode change is not a revert — the SDK no longer cares.
    if (Date.now() > this._expectedModeExpiresAt) {
      this._expectedMode = null;
      return;
    }

    if (to === expected) {
      // Confirmation arrived — clear the latch and don't fire.
      this._expectedMode = null;
      return;
    }

    // Within the window AND the device disagrees with what we asked for.
    // The 'from' side of the revert is the previous confirmed mode if we
    // have one, otherwise the expected mode itself (we never saw the
    // confirmation, but we know what we asked for).
    const revertFrom = previous ?? expected;
    const payload: ModeRevert = { expectedMode: expected, from: revertFrom, to };
    const event: ModeRevertEvent = { seq: this.nextSeq(), ts: this.nowMs(), payload };
    this._expectedMode = null;
    this.modeRevertEventListeners.forEach((listener) => {
      try {
        listener(event);
      } catch (e) {
        console.error('[VoltraClient] mode-revert listener error:', e);
      }
    });
  }

  private notifyConnectionStateChangeEvent(
    from: VoltraConnectionState,
    to: VoltraConnectionState
  ): void {
    if (this.connectionStateChangeEventListeners.size === 0) return;
    const payload: ConnectionStateChange = {
      from,
      to,
      deviceId: this._connectedDeviceId ?? this._lastConnectedDevice?.id ?? 'unknown',
      deviceName: this._connectedDeviceName ?? this._lastConnectedDevice?.name ?? 'unknown',
      lastKnownSettings: this._lastDeviceSettings,
    };
    const event: ConnectionStateChangeEvent = { seq: this.nextSeq(), ts: this.nowMs(), payload };
    this.connectionStateChangeEventListeners.forEach((listener) => {
      try {
        listener(event);
      } catch (e) {
        console.error('[VoltraClient] connection-state wrapper listener error:', e);
      }
    });
  }

  private notifyConnectionLossEvent(
    deviceId: string,
    deviceName: string,
    reason: string,
    lastKnownSettings: DeviceSettings | null
  ): void {
    if (this.connectionLossEventListeners.size === 0) return;
    const payload: ConnectionLoss = { deviceId, deviceName, reason, lastKnownSettings };
    const event: ConnectionLossEvent = { seq: this.nextSeq(), ts: this.nowMs(), payload };
    this.connectionLossEventListeners.forEach((listener) => {
      try {
        listener(event);
      } catch (e) {
        console.error('[VoltraClient] connection-loss listener error:', e);
      }
    });
  }

  private notifyGuidedLoadStateEvent(state: GuidedLoadState): void {
    if (this.guidedLoadStateEventListeners.size === 0) return;
    const payload: GuidedLoadStatePayload = {
      phase: state.phase,
      countdownRemainingMs: state.countdownRemainingMs,
      fitnessModeRaw: state.fitnessModeRaw,
    };
    const event: GuidedLoadStateEvent = { seq: this.nextSeq(), ts: this.nowMs(), payload };
    this.guidedLoadStateEventListeners.forEach((listener) => {
      try {
        listener(event);
      } catch (e) {
        console.error('[VoltraClient] guided-load wrapper listener error:', e);
      }
    });
  }

  /**
   * Sync internal settings state from device-reported settings.
   * Called when the device sends a settings_update notification.
   */
  private syncSettingsFromDevice(deviceSettings: DeviceSettings): void {
    this.recordConfirmedSetting('weight', deviceSettings.baseWeight);
    this.recordConfirmedSetting('chains', deviceSettings.chains);
    this.recordConfirmedSetting('inverseChains', deviceSettings.inverseChains);
    this.recordConfirmedSetting('eccentric', deviceSettings.eccentric);
    this.recordConfirmedSetting('mode', deviceSettings.trainingMode);
    this.recordConfirmedSetting('damperLevel', deviceSettings.damperLevel);
    this.refreshConfirmedStateFlag();
    if (deviceSettings.motorState !== undefined) {
      this.recordMotorReport(deviceSettings.motorState);
    } else {
      this.notifyMotorReportWaiters();
    }
  }

  /**
   * Wait for the device's own report of whether it accepted the connection.
   *
   * @throws ConnectionRefusedError on a status other than accepted, and on a
   *   silent device once the acceptance window closes. Never retries — that
   *   is the caller's decision.
   */
  private async awaitAcceptance(): Promise<void> {
    const report =
      this.pendingAcceptance ??
      (await new Promise<{ accepted: boolean; status: number } | null>((resolve) => {
        const timer = setTimeout(() => {
          this.acceptanceWaiter = null;
          resolve(null);
        }, this.options.acceptanceTimeoutMs);
        this.acceptanceWaiter = (result) => {
          clearTimeout(timer);
          this.acceptanceWaiter = null;
          resolve(result);
        };
      }));
    this.pendingAcceptance = null;

    if (!report) {
      throw new ConnectionRefusedError(
        'Device did not report whether it accepted the connection',
        null
      );
    }
    if (!report.accepted) {
      throw new ConnectionRefusedError('Device refused the connection', report.status);
    }
  }

  /** Hand an inbound acceptance report to whoever is waiting for it. */
  private handleAcceptanceReport(accepted: boolean, status: number): void {
    if (this.acceptanceWaiter) {
      this.acceptanceWaiter({ accepted, status });
      return;
    }
    this.pendingAcceptance = { accepted, status };
  }

  /** Park until the device has reported core state, or the window closes. */
  private waitForConfirmedState(timeoutMs: number): Promise<void> {
    if (this._coreStateConfirmed) return Promise.resolve();

    return new Promise<void>((resolve) => {
      const settle = (): void => {
        clearTimeout(timer);
        this.motorReportWaiters.delete(waiter);
        resolve();
      };
      const waiter: MotorReportWaiter = {
        check: () => {
          if (this._coreStateConfirmed) settle();
        },
        abort: settle,
      };
      const timer = setTimeout(settle, timeoutMs);
      this.motorReportWaiters.add(waiter);
    });
  }

  /**
   * Guard for control writes: connected, and the device has reported this
   * connection's control values.
   *
   * The stop primitives deliberately do not use this — refusing to release the
   * cable because state is unknown would be the more dangerous failure.
   */
  private ensureControlReady(): void {
    this.ensureConnected();
    if (!this._coreStateConfirmed) {
      throw new DeviceStateUnknownError(
        'Device has not reported its state on this connection yet — ' +
          'call refreshDeviceState() before writing a control value'
      );
    }
  }

  /**
   * Write a motor command and report what the device said afterwards.
   *
   * The write landing is not the outcome: only a report from a later
   * generation than the one recorded before the write can confirm. On timeout
   * the device is asked to re-read its state once; if that is also unanswered
   * the motor state is `'unknown'` — never the state we asked for.
   *
   * @throws ConnectionError | CommandError if the write itself fails.
   */
  private async writeMotorCommand(
    frame: Uint8Array,
    expected: MotorReport,
    operation: string
  ): Promise<VoltraMotorState> {
    if (expected === 'released') this.endRow();
    const since = this._motorReportGeneration;
    this._motorState = 'pending';

    try {
      await this.writeFrame(frame);
    } catch (e) {
      this._motorState = 'unknown';
      if (e instanceof ConnectionError) throw e;
      throw new CommandError(`Failed to ${operation}: ${this.getErrorMessage(e)}`, operation);
    }

    const confirmed = await this.confirmMotorReport(expected, since);
    if (confirmed) {
      this._motorState = expected === 'released' ? 'unloaded' : 'engaged';
    } else if (this._motorState === 'pending') {
      // Still pending means nothing was reported at all. A report that landed
      // during the wait already set the state, even when it contradicts what
      // we asked for — that is the device speaking, and it stands.
      this._motorState = 'unknown';
    }
    return this._motorState;
  }

  /** Wait for the report, then once more behind an explicit state re-read. */
  private async confirmMotorReport(expected: MotorReport, since: number): Promise<boolean> {
    const timeoutMs = this.options.motorConfirmationTimeoutMs;
    if (await this.waitForMotorReport(expected, since, timeoutMs)) return true;
    if (!this.isConnected) return false;

    try {
      await this.writeFrame(buildCoreStateReadFrame());
    } catch {
      return false;
    }
    return this.waitForMotorReport(expected, since, timeoutMs);
  }

  /** True once a report newer than `since` says `expected`. */
  private hasMotorReport(expected: MotorReport, since: number): boolean {
    return this._motorReportGeneration > since && this._lastMotorReport === expected;
  }

  /** Park until {@link hasMotorReport} holds, the link drops, or time runs out. */
  private waitForMotorReport(
    expected: MotorReport,
    since: number,
    timeoutMs: number
  ): Promise<boolean> {
    if (this.hasMotorReport(expected, since)) return Promise.resolve(true);

    return new Promise<boolean>((resolve) => {
      const settle = (confirmed: boolean): void => {
        clearTimeout(timer);
        this.motorReportWaiters.delete(waiter);
        resolve(confirmed);
      };
      const waiter: MotorReportWaiter = {
        check: () => {
          if (this.hasMotorReport(expected, since)) settle(true);
        },
        abort: () => settle(false),
      };
      const timer = setTimeout(() => settle(false), timeoutMs);
      this.motorReportWaiters.add(waiter);
    });
  }

  /** Record a value we asked the device for but that it has not echoed. */
  private recordRequestedSetting<K extends keyof VoltraDeviceSettings>(
    key: K,
    value: VoltraDeviceSettings[K]
  ): void {
    this._settings[key] = value;
    this._requestedSettings[key] = value;
  }

  /**
   * Record a value the device reported. It leaves the requested set — the
   * device has now spoken for that key, whatever we asked for.
   */
  private recordConfirmedSetting<K extends keyof VoltraDeviceSettings>(
    key: K,
    value: VoltraDeviceSettings[K] | undefined
  ): void {
    if (value === undefined) return;
    this._settings[key] = value;
    this._confirmedSettings[key] = value;
    delete this._requestedSettings[key];
  }

  /**
   * Record a device report of motor engagement and release anyone waiting on
   * one. The generation counter is what lets a pending command tell this
   * report from one that arrived before its write.
   */
  private recordMotorReport(report: MotorReport): void {
    this._motorReportGeneration++;
    this._lastMotorReport = report;
    this._motorState = report === 'released' ? 'unloaded' : 'engaged';
    this.notifyMotorReportWaiters();
  }

  /** Re-test every parked waiter against the state it is waiting for. */
  private notifyMotorReportWaiters(): void {
    for (const waiter of [...this.motorReportWaiters]) {
      waiter.check();
    }
  }

  /**
   * The device has reported this connection's control values once it has named
   * both the weight and the training mode. An empty reply names neither, so it
   * leaves the flag where it was rather than standing in for a real report.
   */
  private refreshConfirmedStateFlag(): void {
    this._coreStateConfirmed =
      this._confirmedSettings.weight !== undefined && this._confirmedSettings.mode !== undefined;
  }
}
