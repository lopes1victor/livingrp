-- Volta ao volante de quem está a pé quando a ponte vai tirá-lo do mundo (npc.dematerialize:
-- dissolução da comitiva ou reagrupamento). Lógica pura; os natives ficam em server/physical/main.lua.
--
-- Antes: um pedido de 'enter' e 20 s de espera; sem sentar, o segurança ficava parado à vista até o
-- 'forced' (2x o prazo, 600 s). Agora, nesta ordem:
--   * pede 'enter' de novo a cada ENTER_EVERY_MS (a tarefa nativa desiste sozinha);
--   * ped e carro fora da vista de todos: senta pelo plano B ('lw:seat'), sem ninguém ver o salto;
--   * passados GIVE_UP_MS a pé: desiste do carro e sai andando ('wander_foot') até ninguém ver.
-- Nunca fica parado sem motivo: ou caminha até o carro, ou sai andando.
local M = {}

M.ENTER_EVERY_MS = 10000
M.VIEW_EVERY_MS = 2000 -- a checagem de vista custa uma chamada a cada cliente perto
M.SEAT_RETRY_MS = 3000 -- plano B de novo se o banco não pegou
M.GIVE_UP_MS = 60000

local Recall = {}
Recall.__index = Recall

---@param now integer GetGameTimer
function M.new(now)
    return setmetatable({ t0 = now, last_enter = nil, last_seat = -math.huge, last_view = -math.huge, done = nil }, Recall)
end

---Vale gastar a checagem de vista agora?
function Recall:wants_view(now)
    if self.done or now - self.last_view < M.VIEW_EVERY_MS then return false end
    self.last_view = now
    return true
end

---Um passo.
---@param now integer
---@param s { seated: boolean, unseen: boolean? } unseen = ped e carro fora da vista de todos (nil = não checado)
---@return string[] actions 'enter' | 'seat' | 'wander_foot'
---@return string? outcome 'seated' | 'gave_up' (nil = segue tentando)
function Recall:step(now, s)
    if self.done then return {}, self.done end
    if s.seated then
        self.done = 'seated'
        return {}, 'seated'
    end
    if now - self.t0 >= M.GIVE_UP_MS then
        self.done = 'gave_up'
        return { 'wander_foot' }, 'gave_up'
    end
    if s.unseen and now - self.last_seat >= M.SEAT_RETRY_MS then
        self.last_seat = now
        return { 'seat' }, nil
    end
    if self.last_enter == nil or now - self.last_enter >= M.ENTER_EVERY_MS then
        self.last_enter = now
        return { 'enter' }, nil
    end
    return {}, nil
end

return M
