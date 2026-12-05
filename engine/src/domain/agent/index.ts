// API pública do módulo puro do agente (ADR 0004). Sem banco, sem HTTP, sem ponte.
// O LlmIntentParser/factory são exportados à parte (importam o SDK da Anthropic).
export * from './intent.js';
export type * from './context.js';
export * from './parser/IntentParser.js';
export { RuleBasedIntentParser } from './parser/rules/RuleBasedIntentParser.js';
export { normalizeText } from './parser/rules/normalize.js';
export * from './validate/types.js';
export { validate, politicalVerdict } from './validate/Validator.js';
export { billWords, politicalDecisionWords, politicalRequestWords, politicalWhyWords, reasonWords } from './validate/reasons.js';
export {
  alignmentOf,
  regardAfterMessage,
  choosePoliticalOption,
  politicalOptionMeaning,
  politicalOptions,
  scorePoliticalOption,
  type PoliticalChoiceInput,
  type PoliticalChooser,
  type PoliticalSetup,
} from './validate/political.js';
export { guardGist } from './validate/GistGuard.js';
export { etaMinutes } from './validate/eta.js';
export { checkReply } from './reply/ReplyGuard.js';
export * from './reply/templates.js';
export * from './reply/compose.js';
export * from './reply/voice.js';
export * from './reply/filler.js';
export * from './reply/ImmersionGuard.js';
export * from './budget/AiBudget.js';
export * from './social/acts.js';
export * from './social/lexicon.js';
export * from './social/tone.js';
export * from './validate/social.js';
