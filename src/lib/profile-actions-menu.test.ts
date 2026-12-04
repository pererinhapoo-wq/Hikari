import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToString } from "react-dom/server";

import { ProfileIdentityHeader } from "../components/profile/ProfileIdentityHeader";

const headerSource = readFileSync(
  join(process.cwd(), "src/components/profile/ProfileIdentityHeader.tsx"),
  "utf8",
);

test("ProfileIdentityHeader: preserva todos os textos obrigatórios, cores e efeitos do menu Ações do Perfil", () => {
  const requiredTexts = [
    "Ações do Perfil",
    "Selos do Hikari",
    "Conceder H",
    "Conceder selo ADMIN",
    "Conceder HIKARI NEXUS",
    "Conceder selo verificado azul",
    "Ativo",
    "Inativo",
    "Bloquear Usuário",
    "Denunciar perfil",
  ];

  for (const text of requiredTexts) {
    assert.ok(
      headerSource.includes(text),
      `Texto obrigatório ausente em ProfileIdentityHeader.tsx: "${text}"`,
    );
  }

  // Preserva fundo escuro, bordas, destaque HIKARI NEXUS e cores individuais dos selos
  assert.match(headerSource, /bg-\[#12101e\]\/98/);
  assert.match(headerSource, /border-white\/10/);
  assert.match(headerSource, /hikari-animated-border-h/);
  assert.match(headerSource, /hikari-animated-border-nexus/);
  assert.match(headerSource, /text-violet-300/);
  assert.match(headerSource, /text-sky-300/);
  assert.match(headerSource, /text-fuchsia-300/);
  assert.match(headerSource, /text-sky-400/);
});

test("ProfileIdentityHeader: estrutura responsiva sem truncamento do nome e com área independente de status", () => {
  // <header> não deve aplicar overflow-hidden (que cortava Bloquear Usuário / Denunciar perfil)
  const headerTagMatch = headerSource.match(/<header[\s\S]*?>/);
  assert.ok(headerTagMatch, "Tag <header> deve existir");
  assert.doesNotMatch(
    headerTagMatch[0],
    /overflow-hidden/,
    "<header> não deve ter overflow-hidden para não cortar o menu suspenso",
  );
  // Eleva z-index do <header> quando o menu estiver aberto para ficar acima do ProfileNavRail
  assert.match(headerTagMatch[0], /moreMenuOpen \? "z-30" : "z-10"/);

  // Banner mantém arredondamento superior e overflow-hidden próprio
  assert.match(headerSource, /overflow-hidden rounded-t-2xl/);

  // Menu suspenso usa largura responsiva dentro da viewport e rolagem vertical interna segura
  assert.match(
    headerSource,
    /w-\[min\(21rem,calc\(100vw-2\.75rem\)\)\] sm:w-\[21rem\] max-w-\[calc\(100vw-2\.75rem\)\]/,
  );
  assert.match(headerSource, /data-profile-actions-scroll="true"/);
  assert.match(
    headerSource,
    /max-h-\[min\(58dvh,28rem\)\] overflow-y-auto overflow-x-hidden overscroll-contain/,
  );

  // Nome da ação fica em área flexível sem truncate (permite quebra limpa em 2 linhas no mobile)
  const badgeLabelIndex = headerSource.indexOf("data-badge-label={item.key}");
  assert.ok(badgeLabelIndex !== -1);
  const badgeLabelBlock = headerSource.slice(badgeLabelIndex, badgeLabelIndex + 260);
  assert.match(badgeLabelBlock, /min-w-0 flex-1 whitespace-normal break-words leading-snug/);
  assert.doesNotMatch(badgeLabelBlock, /\btruncate\b/);

  // Área de status fica independente à direita com shrink-0, padding esquerdo e whitespace-nowrap
  const badgeStatusIndex = headerSource.indexOf("data-badge-status={item.key}");
  assert.ok(badgeStatusIndex !== -1);
  const badgeStatusBlock = headerSource.slice(badgeStatusIndex, badgeStatusIndex + 750);
  assert.match(badgeStatusBlock, /inline-flex shrink-0 items-center justify-end pl-1/);
  assert.match(badgeStatusBlock, /whitespace-nowrap/);
});

test("ProfileIdentityHeader: renderização SSR funciona sem erros para dono, visitante e Pererinha protegido", () => {
  const adminViewingUser = renderToString(
    React.createElement(ProfileIdentityHeader, {
      name: "Membro Comum",
      nick: "membro_comum",
      bio: "Bio curta",
      image: null,
      isOwner: false,
      followersCount: 10,
      followingCount: 4,
      favorites: [],
      canManageBadges: true,
      onToggleBadge: () => {},
      onBlockAction: () => {},
      onOpenReport: () => {},
      onOpenFollowers: () => {},
      onOpenFollowing: () => {},
      userId: "normal_user_id",
      verifiedBlue: false,
      badgeH: false,
      badgeAdmin: false,
      badgeNexus: false,
    }),
  );
  assert.match(adminViewingUser, /aria-label="Mais opções do perfil"/);
  assert.match(adminViewingUser, /rounded-t-2xl/);

  const pererinhaProfile = renderToString(
    React.createElement(ProfileIdentityHeader, {
      name: "Pererinha",
      nick: "pererinha",
      bio: "",
      image: null,
      isOwner: false,
      followersCount: 100,
      followingCount: 2,
      favorites: [],
      canManageBadges: true,
      onToggleBadge: () => {},
      onBlockAction: () => {},
      onOpenReport: () => {},
      onOpenFollowers: () => {},
      onOpenFollowing: () => {},
      userId: "8lEvwv6wHS1LAnzBzrQ32lUDPupXeEsN",
    }),
  );
  assert.match(pererinhaProfile, /data-verified-badge="pererinha"/);
});
