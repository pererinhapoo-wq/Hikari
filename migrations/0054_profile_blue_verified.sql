-- HIKARI Selo Verificado Azul independente para usuários selecionados
-- Mantém total independência do selo exclusivo do Pererinha (identificado por "pererinha_id"),
-- bem como dos selos H, ADMIN, HIKARI NEXUS e do campo "role".

ALTER TABLE "profile"
  ADD COLUMN IF NOT EXISTS "verifiedBlue" boolean NOT NULL DEFAULT false;
