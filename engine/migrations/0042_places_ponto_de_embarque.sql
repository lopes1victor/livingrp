-- 0042: ponto de embarque/desembarque na via (bug 17 do teste ao vivo do motorista).
-- A coordenada do lugar (x, y, z) é a do prédio e pode ficar fora da via: o NPC rodava em círculo e
-- batia na parede. O ponto de embarque é onde o carro para (meio-fio/via mais próxima); nulo = usa
-- x, y, z (a ponte ainda encaixa o destino no nó de estrada mais próximo). Só colunas novas e nulas:
-- nenhuma linha existente muda.
ALTER TABLE places
  ADD COLUMN boarding_x double precision CHECK (boarding_x IS NULL OR abs(boarding_x) < 10000),
  ADD COLUMN boarding_y double precision CHECK (boarding_y IS NULL OR abs(boarding_y) < 10000),
  ADD COLUMN boarding_z double precision CHECK (boarding_z IS NULL OR abs(boarding_z) < 3000),
  ADD CONSTRAINT places_boarding_all_or_none
    CHECK ((boarding_x IS NULL) = (boarding_y IS NULL) AND (boarding_y IS NULL) = (boarding_z IS NULL));

COMMENT ON COLUMN places.boarding_x IS 'Ponto de embarque/desembarque na via (x); nulo = usa x/y/z do lugar.';
