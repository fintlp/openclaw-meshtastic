import { defineBundledChannelEntry } from "openclaw/plugin-sdk/channel-entry-contract";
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
    registerDashboardMethod(api);
  },
});
