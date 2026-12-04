-- lw_bridge (cliente): aplica a hora virtual enviada pelo servidor ao relógio do jogo (bug 1).
RegisterNetEvent('lw_bridge:clock:sync', function(p)
    if type(p) ~= 'table' then return end
    local h, m, s, ms = math.tointeger(p.h), math.tointeger(p.m), math.tointeger(p.s), math.tointeger(p.ms_per_min)
    if not h or not m or not s or not ms or h < 0 or h > 23 or m < 0 or m > 59 or s < 0 or s > 59 then return end
    SetMillisecondsPerGameMinute(ms)
    NetworkOverrideClockTime(h, m, s)
end)
