// Diretor político (ADR 0015): gatilhos, seleção, regra (H, Y, escada), opções e atos.
export { DEFAULT_DIR_CONFIG, DIR_FORMULA, loadDirectorConfig, type DirectorConfig } from './config.js';
export { actText, applyAct } from './apply.js';
export { counterEffect, counterTitle } from './counter.js';
export { activeConspiracy, attackWarningReady, conspiracyIdOf, type Conspiracy, type WarningReady } from './conspiracy.js';
export { buildOptions, type DirOption } from './options.js';
export { attackRoom, payContract, runStrike, type AttackBlock } from './attack.js';
export { CONTRACTORS, contractorId, ensureContractors } from './contractors.js';
export { POL_KINDS, type ActStance, type ActTier, type PolKind } from './rules.js';
export { politicalHolders, type DirectorDeps } from './select.js';
export { DIRECTOR_CITIZEN_ID, ensureDirectorCitizen, ensureDirectorPhones, warningSignals, type WarningSignal } from './store.js';
export { DIR_TICK, enqueueDirector, registerDirectorTicks, TRIGGER_KINDS, type TriggerKind } from './triggers.js';
