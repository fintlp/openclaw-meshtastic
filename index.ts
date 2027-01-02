import { defineBundledChannelEntry } from "openclaw/plugin-sdk/channel-entry-contract";
import { registerChannelSummaryMethod } from "./src/channel-summary.js";
import { registerDashboardMethod } from "./src/dashboard-method.js";
import { registerLogCommands } from "./src/log-commands.js";
import { registerWeakDmCommands } from "./src/weak-dm-commands.js";

export default defineBundledChannelEntry({
  id: "meshtastic",
  name: "Meshtastic",
  description: "Meshtastic mesh channel plugin (TCP, HTTP or serial)",
  importMetaUrl: import.meta.url,
  plugin: {
    specifier: "./channel-plugin-api.js",
    exportName: "meshtasticPlugin",
  },
  runtime: {
    specifier: "./runtime-api.js",
    exportName: "setMeshtasticRuntime",
  },
  registerFull(api) {
    registerWeakDmCommands(api);
    registerLogCommands(api);
    registerChannelSummaryMethod(api);
  },
  // Runs in full mode (the gateway) and in discovery mode, in which the
  // OpenClaw CLI loads the plugin for `openclaw message send`. The host
  // refuses the whole plugin when a method declared under
  // dashboard.dataBindings in openclaw.plugin.json is not registered.
  registerCapabilities(api) {
    registerDashboardMethod(api);
  },
});
