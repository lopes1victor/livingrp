-- Estado de vida do jogador para o motor (capacidade confront; ADR 0013 §6.1, docs/CONTRACT.md):
-- lógica pura do `player.health_state`. O servidor da ponte é o ponto único de emissão: ele observa o
-- state bag `qbx_medical:deathState` (1 vivo, 2 last stand, 3 morto) e o `qbx_medical:server:playerRespawned`,
-- e junta a cada transição o atacante que o cliente do jogador mandou (onPlayerLaststand/onPlayerDied),
-- quando os dois chegam a até 2 s um do outro, em qualquer ordem. Nada do qbx_medical é editado.
--
--  * Um evento por transição: o mesmo estado repetido no state bag não gera evento.
--  * O primeiro estado de um jogador, seja qual for, é só a base: não gera evento (R5 da revisão do #133).
--    O qbx_medical restaura o deathState no login, e quem entra já morto (3) não abre um `dead` falso.
--    A ponte que reinicia com o jogador já dentro semeia a base pelo valor atual do state bag (`base`).
--  * O "vivo" que vem depois do `respawned` (o qbx revive o ped no hospital) é absorvido.
--  * transition_seq cresce sempre, inclusive depois de a ponte reiniciar: max(último + 1, relógio em ms),
--    com o último gravado no KVP (como o state_seq do npc.entity.state).
--  * O atacante já chega validado pelo servidor (ped da ponte em cena contra o jogador, ou até 10 s depois);
--    aqui ele só é juntado à transição certa.
local M = {}

M.JOIN_MS = 2000
M.STATE_OF = { [1] = 'alive', [2] = 'last_stand', [3] = 'dead' }
M.SEQ_PREFIX = 'lw:health_seq:'

---Nome do estado a partir do valor do state bag (nil = valor desconhecido: ignorado).
---@param v any
---@return 'alive'|'last_stand'|'dead'|nil
function M.state_of(v)
    local n = math.tointeger(tonumber(v))
    return n and M.STATE_OF[n] or nil
end

local Tracker = {}
Tracker.__index = Tracker

---@param opts? { store?: { get: fun(k: string): table?, set: fun(k: string, v: table) }, join_ms?: integer }
function M.new(opts)
    opts = opts or {}
    return setmetatable({
        store = opts.store,
        join_ms = opts.join_ms or M.JOIN_MS,
        last = {},    -- citizenid -> último estado visto
        pending = {}, -- citizenid -> lista FIFO de transições ainda não emitidas
        reports = {}, -- citizenid -> atacante que chegou antes da transição { state, attacker, weapon, at_ms }
        seqs = {},    -- citizenid -> último transition_seq (cache do KVP)
    }, Tracker)
end

---Próximo transition_seq do jogador: max(último + 1, relógio em ms), persistido.
---@param cid string
---@param wall_ms integer relógio de parede em ms (os.time() * 1000)
---@return integer
function Tracker:next_seq(cid, wall_ms)
    local last = self.seqs[cid]
    if last == nil and self.store then
        local rec = self.store.get(M.SEQ_PREFIX .. cid)
        last = rec and math.tointeger(tonumber(rec.seq)) or nil
    end
    local seq = math.max((last or 0) + 1, math.tointeger(wall_ms) or 0)
    self.seqs[cid] = seq
    if self.store then self.store.set(M.SEQ_PREFIX .. cid, { seq = seq }) end
    return seq
end

local function push(self, cid, tr)
    local q = self.pending[cid]
    if not q then
        q = {}
        self.pending[cid] = q
    end
    q[#q + 1] = tr
end

---Mudança do state bag `qbx_medical:deathState`.
---@param cid string
---@param state 'alive'|'last_stand'|'dead'
---@param now_ms integer relógio do jogo (janela de junção)
---@param wall_ms integer relógio de parede em ms (transition_seq)
---@param coords table posição do jogador agora
---@return boolean nova transição?
function Tracker:on_state(cid, state, now_ms, wall_ms, coords)
    local last = self.last[cid]
    if state == last then return false end
    if last == nil or (state == 'alive' and last == 'respawned') then
        self.last[cid] = state -- base (login ou ponte reiniciada), ou o revive do hospital depois do respawned
        return false
    end
    self.last[cid] = state
    local tr = { citizenid = cid, state = state, at_ms = now_ms, wall_ms = wall_ms, coords = coords, seq = self:next_seq(cid, wall_ms) }
    if state == 'alive' then
        tr.resolved = true -- revivido (médico, admin): sem atacante
    else
        local r = self.reports[cid]
        if r and r.state == state and now_ms - r.at_ms <= self.join_ms then
            tr.attacker, tr.weapon, tr.resolved = r.attacker, r.weapon, true
            self.reports[cid] = nil
        end
    end
    push(self, cid, tr)
    return true
end

---Só registra o estado, sem transição: a base de quem já estava dentro quando a ponte subiu, e o que
---muda com a agressão desligada (lw_agr_enabled), para religar sem uma transição falsa.
---@param state 'alive'|'last_stand'|'dead'|'respawned'
function Tracker:base(cid, state)
    self.last[cid] = state
end

---B3 da revisão do #133: a base de quem a ponte acabou de conhecer (login, ou a ressincronização depois
---de um restart), só se ainda não houver estado: nunca apaga uma transição já vista.
---@return boolean seeded
function Tracker:seed(cid, state)
    if self.last[cid] ~= nil then return false end
    self.last[cid] = state
    return true
end

---`qbx_medical:server:playerRespawned` (o jogador apertou a tecla; o hospital é do qbx_ambulancejob).
---@param fee_source string? 'qbx_ambulancejob' quando o recurso está rodando
---@return boolean nova transição?
function Tracker:on_respawned(cid, now_ms, wall_ms, coords, fee_source)
    local last = self.last[cid]
    if last == 'alive' or last == 'respawned' then return false end
    self.last[cid] = 'respawned'
    push(self, cid, {
        citizenid = cid, state = 'respawned', at_ms = now_ms, wall_ms = wall_ms, coords = coords, resolved = true,
        seq = self:next_seq(cid, wall_ms), fee_source = fee_source,
    })
    return true
end

---Atacante mandado pelo cliente do jogador (já validado pelo servidor; nil = não é ped da ponte em cena).
---Junta à transição do mesmo estado que chegou há até 2 s, ou guarda para a que chegar em até 2 s.
---@param state 'last_stand'|'dead'
---@param attacker string? citizen_id do NPC
---@param weapon string? weapon_code
function Tracker:on_attacker(cid, state, attacker, weapon, now_ms)
    for _, tr in ipairs(self.pending[cid] or {}) do
        if not tr.resolved and tr.state == state and now_ms - tr.at_ms <= self.join_ms then
            tr.resolved = true
            if attacker then tr.attacker, tr.weapon = attacker, weapon end
            return true
        end
    end
    self.reports[cid] = { state = state, attacker = attacker, weapon = attacker and weapon or nil, at_ms = now_ms }
    return false
end

---Transições prontas para emitir, na ordem de cada jogador: com o atacante resolvido ou com a janela
---de junção vencida. Uma transição presa segura as seguintes do mesmo jogador (ordem do seq).
---@return table[] { citizenid, state, seq, wall_ms, coords, attacker?, weapon?, fee_source? }
function Tracker:flush(now_ms)
    local out = {}
    for cid, q in pairs(self.pending) do
        local i = 1
        while i <= #q do
            local tr = q[i]
            if not (tr.resolved or now_ms - tr.at_ms >= self.join_ms) then break end
            out[#out + 1] = tr
            i = i + 1
        end
        if i > #q then
            self.pending[cid] = nil
        elseif i > 1 then
            self.pending[cid] = { table.unpack(q, i) }
        end
    end
    for cid, r in pairs(self.reports) do
        if now_ms - r.at_ms > self.join_ms then self.reports[cid] = nil end
    end
    table.sort(out, function(a, b) return a.seq < b.seq end)
    return out
end

---Payload do `player.health_state` (contrato) a partir de uma transição pronta.
---@param tr table
---@param at string ISO-8601 UTC
function M.payload(tr, at)
    local p = {
        citizenid = tr.citizenid,
        state = tr.state,
        transition_seq = tr.seq,
        coords = tr.coords,
        at = at,
    }
    if tr.attacker then
        p.attacker_citizen_id = tr.attacker
        p.weapon_code = tr.weapon
    end
    if tr.state == 'respawned' and tr.fee_source then p.fee_source = tr.fee_source end
    return p
end

return M
