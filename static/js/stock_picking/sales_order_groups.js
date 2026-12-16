/*
 * Agrupamento dos pickings por pedido de venda, com o botão VALIDAR TODOS.
 *
 * Segue o modelo da Conferência Expedição. O card do pedido é montado em volta
 * dos cards que o base.js já criou, então os botões de cada picking continuam
 * os mesmos da etapa. Uso, depois do base.js:
 *
 *   const groups = window.AppSalesOrderGroups.create({ ... });
 *   inventory.configure({ onAfterRender: groups.render });
 */
(function () {
    "use strict";

    const inventory = window.AppInventory;

    if (!inventory) {
        console.error("O controlador compartilhado do inventário não foi carregado.");
        return;
    }

    const NO_SALES_ORDER_KEY = "__NO_SALES_ORDER__";

    // Mesma validação do botão individual do picking.
    async function validatePicking(record) {
        const response = await fetch(
            `/api/inventario/pickings/${record.id}/validar`,
            { method: "POST" },
        );
        const data = await response.json().catch(() => ({}));

        if (!response.ok) {
            throw new Error(data.detail || "Não foi possível validar o picking.");
        }
    }

    // Mesmas regras de updateValidationButtonsState, do base.js.
    function getValidationBlockReason(record) {
        if (Number(record.receivedQuantity) <= 0) {
            return "sem quantidade recebida";
        }

        return record.divergencia_peso_picking ? "com divergência de peso" : null;
    }

    const DEFAULT_OPTIONS = {
        // Registros da etapa que entram nos grupos.
        includesRecord: () => true,
        // Separa o mesmo pedido em mais de um card (ex.: por responsável).
        getSectionKey: () => "",
        // Posiciona os cards dos pedidos na tela.
        renderCards: (container, entries) =>
            container.replaceChildren(...entries.map(({ card }) => card)),
        // Campos adicionais do resumo, no formato [título, valor].
        getExtraSummary: () => [],
        // Motivo que impede validar o picking, ou null se ele pode ser validado.
        getBlockReason: getValidationBlockReason,
        // Executa a ação em um único picking; lança erro se falhar.
        validateRecord: validatePicking,
        getLocations: (record) => record.materialLocations || [],
        confirmationText: (count, orderName) =>
            `Deseja validar ${count} picking(s) do pedido ${orderName}?`,
        successMessage: (count) => `${count} PICKING(S) VALIDADO(S) COM SUCESSO`,
        // Avisa quantos pickings serão validados com quantidade parcial.
        warnPartialQuantity: true,
        // Atualiza a lista depois da validação, se a etapa precisar.
        afterValidation: null,
    };

    function formatNumber(value, maximumFractionDigits = 2) {
        return new Intl.NumberFormat("pt-BR", { maximumFractionDigits })
            .format(Number(value) || 0);
    }

    function joinDistinct(values, emptyText) {
        return [...new Set(values.filter(Boolean).map(String))].join(", ") || emptyText;
    }

    function createElement(tagName, className, text = "") {
        const element = document.createElement(tagName);
        element.className = className;
        element.textContent = text;
        return element;
    }

    // O Odoo devolve o traceback inteiro; a mensagem útil é a última linha.
    function getShortError(error) {
        const lines = String(error?.message || "")
            .replace(/^<Fault [^:]*: ['"]/, "")
            .replace(/['"]>$/, "")
            .split(/\\n|\n/)
            .map((line) => line.trim())
            .filter(Boolean);

        return (lines[lines.length - 1] || "erro desconhecido").slice(0, 160);
    }

    function create(customOptions = {}) {
        const options = { ...DEFAULT_OPTIONS, ...customOptions };
        let activeGroupKey = null;

        function getGroupKey(record) {
            return `${options.getSectionKey(record)}:${record.pedido_venda_id || NO_SALES_ORDER_KEY}`;
        }

        // A pesquisa pode mostrar só parte dos pickings. O resumo e o VALIDAR
        // TODOS valem sempre para o pedido inteiro.
        function getOrderRecords(key) {
            return inventory.getStageRecords().filter((record) => (
                !record.validated &&
                getGroupKey(record) === key &&
                options.includesRecord(record)
            ));
        }

        function groupRecords(visibleRecords) {
            const groups = new Map();

            for (const record of visibleRecords) {
                const key = getGroupKey(record);

                if (!groups.has(key)) {
                    groups.set(key, {
                        key,
                        hasSalesOrder: Boolean(record.pedido_venda_id),
                        name: record.pedido_venda_id
                            ? record.pedido_venda_name || `PV ${record.pedido_venda_id}`
                            : "SEM PEDIDO DE VENDA",
                        client: record.cliente || "Cliente não definido",
                        visibleRecords: [],
                    });
                }

                groups.get(key).visibleRecords.push(record);
            }

            return [...groups.values()];
        }

        function createSummary(records) {
            // Um mesmo volume pode ter itens de mais de um picking.
            const volumes = new Set(
                records.flatMap((record) => (record.move_lines || [])
                    .map((line) => line.result_package_id?.[0])
                    .filter(Boolean)),
            );
            const weight = records.reduce(
                (total, record) => total + (Number(record.totalWeight) || 0),
                0,
            );
            const totalPickings = Math.max(
                Number(records[0]?.totalPickingCount) || 0,
                records.length,
            );

            const summary = createElement("div", "sales-order-summary");
            [
                ["Quantidade de Volumes", formatNumber(volumes.size, 0)],
                ["Peso Total", `${formatNumber(weight)} kg`],
                ["Total de itens", `${records.length}/${totalPickings}`],
                ["Local dos materiais", joinDistinct(
                    records.flatMap(options.getLocations),
                    "Não definido",
                )],
                ["Transportadora", joinDistinct(
                    records.map((record) => record.carrier),
                    "Não definida",
                )],
                ...options.getExtraSummary(records),
            ].forEach(([label, value]) => {
                const field = createElement("div", "sales-order-summary-field");
                field.append(
                    createElement("span", "sales-order-summary-label", label),
                    createElement("strong", "sales-order-summary-value", value),
                );
                summary.append(field);
            });

            return summary;
        }

        function getConfirmationText(group, ready, blocked) {
            const sentences = [options.confirmationText(ready.length, group.name, ready)];
            const partial = ready.filter((record) => (
                Number(record.receivedQuantity) < Number(record.expectedQuantity)
            ));

            if (options.warnPartialQuantity && partial.length) {
                sentences.push(
                    `Atenção: ${partial.length} com quantidade menor que a esperada.`,
                );
            }

            if (blocked.length) {
                const reasons = joinDistinct(blocked.map(options.getBlockReason), "");
                sentences.push(`${blocked.length} ficará(ão) de fora: ${reasons}.`);
            }

            return sentences.join(" ");
        }

        async function validateGroup(group) {
            if (inventory.isActionInProgress()) {
                return;
            }

            const records = getOrderRecords(group.key);
            const ready = records.filter((record) => !options.getBlockReason(record));
            const blocked = records.filter((record) => options.getBlockReason(record));

            if (!ready.length) {
                return;
            }

            const confirmed = await window.AppUI.confirmAction({
                kicker: "VALIDAÇÃO DO PEDIDO",
                title: "VALIDAR TODOS OS PICKINGS",
                text: getConfirmationText(group, ready, blocked),
                confirmLabel: "VALIDAR TODOS",
            });

            if (!confirmed || inventory.isActionInProgress()) {
                return;
            }

            await inventory.runAction(async () => {
                const validatedIds = new Set();
                const failures = [];

                // Um por vez, como no botão individual. A falha de um picking
                // não impede a validação dos demais.
                for (const record of ready) {
                    try {
                        await options.validateRecord(record);
                        validatedIds.add(Number(record.id));
                    } catch (error) {
                        console.error(`Erro ao validar o picking ${record.reference}:`, error);
                        failures.push({ record, error });
                    }
                }

                inventory.removeRecords((record) => validatedIds.has(Number(record.id)));

                if (validatedIds.size && options.afterValidation) {
                    try {
                        await options.afterValidation();
                    } catch (error) {
                        // Os pickings já foram validados; só a lista ficou antiga.
                        console.error("Erro ao atualizar a lista após a validação:", error);
                    }
                }

                if (!failures.length) {
                    inventory.showToast(options.successMessage(validatedIds.size));
                    return;
                }

                const names = failures.map(({ record }) => record.reference).join(", ");
                inventory.showToast(
                    `${validatedIds.size} de ${ready.length} concluído(s). ` +
                    `Falha em ${names}: ${getShortError(failures[0].error)}`,
                    "!",
                );
            });
        }

        function createGroupCard(group, cardsById) {
            const records = getOrderRecords(group.key);
            const isOpen = () => activeGroupKey === group.key;

            const section = createElement("section", "sales-order-card");
            section.dataset.salesOrderKey = group.key;

            const validateButton = createElement(
                "button",
                "sales-order-validate",
                "VALIDAR TODOS",
            );
            validateButton.type = "button";
            validateButton.disabled = !group.hasSalesOrder || records.every(options.getBlockReason);
            if (group.hasSalesOrder && validateButton.disabled) {
                validateButton.title =
                    `Pickings ${joinDistinct(records.map(options.getBlockReason), "")}.`;
            }
            validateButton.addEventListener("click", () => validateGroup(group));

            const toggle = createElement("span", "sales-order-toggle");
            const headerActions = createElement("div", "sales-order-header-actions");
            headerActions.append(validateButton, toggle);

            const header = createElement("div", "sales-order-header");
            header.append(
                createElement("span", "sales-order-title", `${group.name} - ${group.client}`),
                headerActions,
            );

            const recordsContainer = createElement("div", "sales-order-records");
            recordsContainer.append(
                ...group.visibleRecords
                    .map((record) => cardsById.get(String(record.id)))
                    .filter(Boolean),
            );

            function updateOpenState() {
                toggle.textContent = isOpen() ? "▲" : "▼";
                recordsContainer.classList.toggle("hidden", !isOpen());
            }

            section.updateOpenState = updateOpenState;
            section.addEventListener("click", (event) => {
                if (event.target.closest("button, .sales-order-records")) {
                    return;
                }

                activeGroupKey = isOpen() ? null : group.key;
                // Apenas um pedido fica aberto por vez.
                document
                    .querySelectorAll("#pickingsContainer .sales-order-card")
                    .forEach((card) => card.updateOpenState());
            });

            updateOpenState();
            section.append(header, createSummary(records), recordsContainer);
            return section;
        }

        // Chamada pelo base.js depois de cada render (onAfterRender).
        function render(visibleRecords) {
            const container = document.getElementById("pickingsContainer");

            if (!container) {
                return;
            }

            const cardsById = new Map(
                [...container.querySelectorAll(".picking-card")].map(
                    (card) => [card.dataset.recordId, card],
                ),
            );

            options.renderCards(
                container,
                groupRecords(visibleRecords).map((group) => ({
                    group,
                    card: createGroupCard(group, cardsById),
                })),
            );
        }

        return Object.freeze({ render });
    }

    window.AppSalesOrderGroups = Object.freeze({ create, getValidationBlockReason });
}());
