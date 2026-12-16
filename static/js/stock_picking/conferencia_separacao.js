(function () {
    "use strict";

    const inventory = window.AppInventory;
    let selectedMissingMaterialPicking = null;

    if (!inventory) {
        console.error(
            "O controlador compartilhado do inventario não foi carregado.",
        );
        return;
    }

    // Confere um picking. Usada pelo botão CONFERIR e pelo VALIDAR TODOS.
    async function conferirSeparacao(picking) {
        const response = await fetch(
            `/api/inventario/pickings/${picking.id}/conferido-separacao`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    picking_id: picking.id,
                }),
            },
        );

        const data = await response.json().catch(() => ({}));

        if (!response.ok) {
            throw new Error(
                data.detail ||
                "Não foi possível conferir a separação.",
            );
        }

        // Mantém atual o contador de conferidos dos pickings que restam no PV.
        for (const record of inventory.getStageRecords()) {
            if (picking.pedido_venda_id && record.pedido_venda_id === picking.pedido_venda_id) {
                record.conferidoCount = (Number(record.conferidoCount) || 0) + 1;
            }
        }
    }

    // Botao para realizar a Conferência de Separação
    function createConferenciaSeparacaoAction(context, picking) {
        const button = document.createElement("button");

        button.type = "button";
        button.className = "main-action conference-action";
        button.innerHTML = AppIcons.svg("check", "action-icon-small") + "CONFERIR";

        button.addEventListener("click", async () => {
            if (inventory.isActionInProgress()) {
                return;
            }

            const confirmed = await window.AppUI.confirmAction({
                kicker: "CONFERÊNCIA",
                title: "CONFIRMAR CONFERÊNCIA",
                text: `Deseja realmente conferir o picking ${picking.pv}?`,
                confirmLabel: "CONFERIR",
            });
            if (!confirmed) {
                return;
            }

            try {
                await inventory.runAction(async () => {
                    await conferirSeparacao(picking);

                    inventory.showToast(
                        `Picking ${picking.pv} conferido com sucesso!`,
                    );

                    inventory.removeRecords(
                        (record) =>
                            Number(record.id) === Number(picking.id),
                    );
                });
            } catch (error) {
                console.error(
                    "Erro ao conferir separação:",
                    error,
                );

                inventory.showToast(
                    error.message ||
                    "Não foi possível conferir a separação.",
                    "!",
                );
            }
        });

        return button;
    }

    function normalizeTagIds(record) {
        const rawTagIds = Array.isArray(record?.tagIds)
            ? record.tagIds
            : Array.isArray(record?.tag_ids)
                ? record.tag_ids
                : [];

        return rawTagIds
            .map((tag) => {
                if (Array.isArray(tag)) {
                    return Number(tag[0]);
                }

                if (tag && typeof tag === "object") {
                    return Number(tag.id ?? tag.value ?? tag.tag_id ?? 0);
                }

                return Number(tag);
            })
            .filter((tagId) => Number.isFinite(tagId));
    }

    function hasMissingMaterialTag(record) {
        return normalizeTagIds(record).includes(38);
    }

    function openMissingMaterialModal(picking) {
        selectedMissingMaterialPicking = picking;

        const pickingName = document.getElementById("missingMaterialPicking");
        const qtdDemanda = document.getElementById("missingMaterialQtdDemanda");
        const qtdSeparada = document.getElementById("missingMaterialQtdSeparada");
        const qtdFalta = document.getElementById("missingMaterialQtdFalta");
        const disposicao = document.getElementById("missingMaterialDisposicao");
        const dispositionSelected = document.getElementById("missingMaterialDispositionSelected");

        if (pickingName) {
            pickingName.value = picking?.reference || picking?.name || `Picking ${picking?.id || ""}`;
        }
        if (qtdDemanda) {
            qtdDemanda.value = String(Number(picking?.expectedQuantity || 0));
        }
        if (qtdSeparada) {
            qtdSeparada.value = String(Number(picking?.receivedQuantity || 0));
        }
        if (qtdFalta) {
            const demanda = Number(picking?.expectedQuantity || 0);
            const separada = Number(picking?.receivedQuantity || 0);
            qtdFalta.value = String(Math.max(0, demanda - separada));
        }
        if (disposicao) {
            disposicao.value = "";
        }
        if (dispositionSelected) {
            dispositionSelected.textContent = "Selecione uma opção";
        }

        closeMissingMaterialDispositionDropdown();

        window.AppUI.openModal("missingMaterialModal");
    }

    function closeMissingMaterialDispositionDropdown() {
        const selector = document.getElementById("missingMaterialDispositionSelector");
        const dropdown = document.getElementById("missingMaterialDispositionDropdown");

        dropdown?.classList.add("hidden");
        selector?.classList.remove("open");
        selector?.setAttribute("aria-expanded", "false");
    }

    function toggleMissingMaterialDispositionDropdown() {
        const selector = document.getElementById("missingMaterialDispositionSelector");
        const dropdown = document.getElementById("missingMaterialDispositionDropdown");

        if (!selector || !dropdown) {
            return;
        }

        const willOpen = dropdown.classList.contains("hidden");
        dropdown.classList.toggle("hidden", !willOpen);
        selector.classList.toggle("open", willOpen);
        selector.setAttribute("aria-expanded", String(willOpen));
    }

    function initializeMissingMaterialDispositionSelector() {
        const selector = document.getElementById("missingMaterialDispositionSelector");
        const dropdown = document.getElementById("missingMaterialDispositionDropdown");
        const dispositionInput = document.getElementById("missingMaterialDisposicao");
        const dispositionSelected = document.getElementById("missingMaterialDispositionSelected");

        selector?.addEventListener("click", toggleMissingMaterialDispositionDropdown);

        dropdown?.querySelectorAll("[data-value]").forEach((option) => {
            option.addEventListener("click", () => {
                if (dispositionInput) {
                    dispositionInput.value = option.dataset.value || "";
                }
                if (dispositionSelected) {
                    dispositionSelected.textContent = option.textContent.trim();
                }
                closeMissingMaterialDispositionDropdown();
            });
        });

        document.addEventListener("click", (event) => {
            if (!event.target.closest(".missing-material-disposition-selector") &&
                !event.target.closest(".missing-material-disposition-dropdown")) {
                closeMissingMaterialDispositionDropdown();
            }
        });
    }

    initializeMissingMaterialDispositionSelector();

    function createMissingMaterialBanner(picking) {
        const banner = createElement("div", "missing-material-banner");
        const label = createElement(
            "strong",
            "missing-material-label",
            "FALTA DE MATERIAL",
        );
        const action = createElement(
            "button",
            "missing-material-action",
            "RESOLVA",
        );

        action.type = "button";
        action.setAttribute("aria-label", "Resolver falta de material");
        action.dataset.picking = JSON.stringify(picking);
        action.addEventListener("click", () => {
            openMissingMaterialModal(action.dataset.picking ? JSON.parse(action.dataset.picking) : null);
        });

        banner.append(label, action);
        return banner;
    }

    function enhanceCard(card, picking, context) {
        // Herda o Card base e adiciona funcionalidades específicas para a separacao
        const clientInfo = context.main.querySelector(".client-info");
        const moveLines = picking.move_lines || [];
        const volumesCount = moveLines.length;
        const totalWeight = moveLines.reduce(
            (total, line) => total + (Number(line.peso) || 0),
            0,
        );

        if (clientInfo) {
            const packageInfo = createElement(
                "div",
                "package-info",
            );
            const packageLabel = createElement(
                "strong",
                "",
                "Volumes / Peso",
            );
            const packageValue = createElement(
                "h3",
                "",
                `${volumesCount} volumes / ${totalWeight.toFixed(2)} Kg`,
            );

            packageInfo.append(packageLabel, packageValue);
            clientInfo.replaceWith(packageInfo);
        }

        const existingMissingMaterialBanner = card.querySelector(
            ".missing-material-banner",
        );
        const hasMissingMaterial = hasMissingMaterialTag(picking);

        card.classList.toggle("missing-material", hasMissingMaterial);

        if (hasMissingMaterial) {
            if (!existingMissingMaterialBanner) {
                card.appendChild(createMissingMaterialBanner(picking));
            }

            card
                .querySelectorAll("button, input, select, textarea")
                .forEach((control) => {
                    if (!control.classList.contains("missing-material-action")) {
                        control.disabled = true;
                    }
                });
        } else {
            existingMissingMaterialBanner?.remove();
            card
                .querySelectorAll("button, input, select, textarea")
                .forEach((control) => {
                    control.disabled = false;
                });
        }

        // Substitui as ações originais pelas específicas desta tela
        context.replacePrimaryActions([
            context.createQualityAction(),
            createConferenciaSeparacaoAction(context, picking),
        ]);
    }

    function createElement(tagName, className, text) {
        const element = document.createElement(tagName);

        if (className) {
            element.className = className;
        }

        if (text !== undefined) {
            element.textContent = text;
        }

        return element;
    }

    function getUserGroupKey(record) {
        return record.userId
            ? String(record.userId)
            : "__NO_USER__";
    }

    // Mantém a separação por responsável, com os pedidos dentro de cada um.
    function renderUserGroups(container, entries) {
        const groupsByUser = new Map();

        for (const { group, card } of entries) {
            const [record] = group.visibleRecords;
            const userKey = getUserGroupKey(record);

            if (!groupsByUser.has(userKey)) {
                groupsByUser.set(userKey, {
                    userName: record.userName || "SEM RESPONSÁVEL",
                    itemCount: 0,
                    cards: [],
                });
            }

            const userGroup = groupsByUser.get(userKey);
            userGroup.itemCount += group.visibleRecords.length;
            userGroup.cards.push(card);
        }

        container.replaceChildren(
            ...Array.from(groupsByUser.values()).map((userGroup) => {
                const userCard = createElement("section", "conference-user-group");
                const userHeader = createElement("header", "conference-user-header");
                const pvList = createElement("div", "conference-user-pvs");

                userHeader.append(
                    createElement("strong", "conference-user-name", userGroup.userName),
                    createElement(
                        "span",
                        "conference-user-count",
                        `${userGroup.itemCount} ITENS`,
                    ),
                );
                pvList.append(...userGroup.cards);
                userCard.append(userHeader, pvList);

                return userCard;
            }),
        );
    }

    // Agrupa por responsável e pedido de venda. Nesta etapa, VALIDAR TODOS
    // repete a ação CONFERIR em cada picking do card.
    const salesOrderGroups = window.AppSalesOrderGroups.create({
        getSectionKey: getUserGroupKey,
        renderCards: renderUserGroups,
        getExtraSummary: ([record]) => record?.pedido_venda_id
            ? [["Conferidos", `${record.conferidoCount || 0}/${record.totalPickingCount || 0}`]]
            : [],
        getBlockReason: (picking) => hasMissingMaterialTag(picking)
            ? "com falta de material"
            : null,
        validateRecord: conferirSeparacao,
        confirmationText: (count, orderName, [record]) =>
            `Deseja conferir ${count} picking(s) do pedido ${orderName}, ` +
            `${record.userName ? `separados por ${record.userName}` : "sem responsável"}?`,
        successMessage: (count) => `${count} PICKING(S) CONFERIDO(S) COM SUCESSO`,
    });

    async function submitMissingMaterialTicket(event) {
        event.preventDefault();

        const picking = selectedMissingMaterialPicking;
        const qtdDemanda = document.getElementById("missingMaterialQtdDemanda")?.value;
        const qtdSeparada = document.getElementById("missingMaterialQtdSeparada")?.value;
        const qtdFalta = document.getElementById("missingMaterialQtdFalta")?.value;
        const disposicao = document.getElementById("missingMaterialDisposicao")?.value;

        if (!picking || qtdDemanda === undefined || qtdSeparada === undefined || qtdFalta === undefined || !disposicao) {
            inventory.showToast("Preencha todos os campos antes de abrir o ticket.", "⚠️");
            return;
        }

        try {
            await inventory.runAction(async () => {
                const response = await fetch("/api/inventario/helpdesk/falta-material", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        picking_id: picking.id,
                        qtd_demanda_fms: Number(qtdDemanda),
                        qtd_separada_fms: Number(qtdSeparada),
                        qtd_falta_fms: Number(qtdFalta),
                        disposicao_falta_fms: disposicao,
                    }),
                });

                const data = await response.json().catch(() => ({}));
                if (!response.ok) {
                    throw new Error(data.detail || "Não foi possível abrir o ticket.");
                }

                window.AppUI.closeModal("missingMaterialModal");
                selectedMissingMaterialPicking = null;
                inventory.showToast(`Ticket de falta de material aberto: ${data.ticket_id}`, "✓");
            });
        } catch (error) {
            console.error("Erro ao abrir ticket de falta de material:", error);
            inventory.showToast(error.message || "Não foi possível abrir o ticket.", "✗");
        }
    }

    document
        .getElementById("missingMaterialForm")
        ?.addEventListener("submit", submitMissingMaterialTicket);

    inventory.configure({
        enhanceCard,
        onAfterRender: salesOrderGroups.render,
    });
}());
