import type { FactoryConfig } from "../types.js";
import { AetherA2aAdapter } from "./aether-a2a-adapter.js";
import { CliAgentAdapter } from "./cli-adapter.js";
import { LocalCliAdapter } from "./local-cli-adapter.js";
import { MockAgentAdapter } from "./mock-adapter.js";
import { OpenAICompatibleAdapter } from "./openai-adapter.js";
import type { AgentAdapter } from "./types.js";

export function createAdapter(
  providerId: string,
  config: FactoryConfig,
  configDir: string
): AgentAdapter {
  const providerCfg = config.providers[providerId];
  if (!providerCfg) {
    throw new Error(`Unknown provider '${providerId}' in FactoryConfig`);
  }
  switch (providerCfg.kind) {
    case "local-cli":
      return new LocalCliAdapter(providerId, providerCfg);
    case "aether-a2a":
      return new AetherA2aAdapter(providerId, providerCfg, config.aetherHub);
    case "openai-compatible":
      return new OpenAICompatibleAdapter(providerId, providerCfg, configDir);
    case "cli-agent":
      return new CliAgentAdapter(providerId, providerCfg);
    case "mock":
      return new MockAgentAdapter(providerId, providerCfg, configDir);
    default:
      throw new Error(`Unsupported provider kind for '${providerId}'`);
  }
}
