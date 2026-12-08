import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToString } from "react-dom/server";
import { ProfileEditModal } from "./ProfileEditModal";

describe("ProfileEditModal — Component Rendering & Form Submission Flow", () => {
  it("renderiza o modal corretamente quando aberto com os dados iniciais", () => {
    const html = renderToString(
      React.createElement(ProfileEditModal, {
        isOpen: true,
        initialName: "Test User",
        initialNick: "testuser",
        initialBio: "Hello bio",
        initialImage: null,
        initialBannerUrl: null,
        initialFavorites: ["Tag1"],
        onClose: () => {},
        onSave: async () => {},
      })
    );

    assert.ok(html.includes("Editar Perfil"), "Deve exibir o título Editar Perfil");
    assert.ok(html.includes("testuser"), "Deve exibir o nick inicial");
    assert.ok(html.includes("Hello bio"), "Deve exibir a bio inicial");
    assert.ok(html.includes("Salvar Alterações"), "Deve exibir o botão Salvar Alterações");
  });

  it("não renderiza nada quando isOpen é false", () => {
    const html = renderToString(
      React.createElement(ProfileEditModal, {
        isOpen: false,
        initialName: "",
        initialNick: "",
        initialBio: "",
        initialImage: null,
        initialBannerUrl: null,
        initialFavorites: [],
        onClose: () => {},
        onSave: async () => {},
      })
    );

    assert.equal(html, "");
  });
});
