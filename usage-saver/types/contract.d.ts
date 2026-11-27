// usage-saver's contract: the one session state value the mod keeps in $.state.
// refuseOnce: the stale-wake refusals of this session, "<agent id>|<start of its last request in ms>" ->
// when the refusal was made (ms). Written BEFORE a refusal and read before each one, so a reload of the mod
// can never refuse one lapse twice (PLAN K9, project decision). A state file in the data folder mirrors it.
// 0.5.0 R1.3: the 0.4.6 namespace is not read (a refusal 0.4.6 recorded is not carried over). The
// refuse-once records are mirrored in <data>/state/<sid>/lifecycle/, which is what a reload of this version reads.
export type UsageSaverRefuseOnce = { [lapseKey: string]: number };
declare module 'claude-code' {
  interface PluginState {
    'usage-saver': {
      refuseOnce: UsageSaverRefuseOnce;
    };
  }
}
