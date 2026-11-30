(function () {
    "use strict";
    // Módulo JS do beneficiamento: kanban com as etapas do modelo
    // "beneficiamento" (stage_id). Os registros continuam sendo carregados
    // e pesquisados pelo controlador compartilhado (AppInventory); este
    // módulo apenas distribui os cards nas colunas.

    const inventory = window.AppInventory;
    if (!inventory) {
        console.error("O controlador compartilhado do inventario não foi carregado.");
        return;
    }

    const STAGE_KEY = document.body.dataset.stageKey || "beneficiamento";

    // Cor do status de cada coluna, seguindo os status das outras etapas.
    const STATUS_CLASS_BY_TONE = {
        pending: "status-waiting",
        progress: "status-progress",
        completed: "status-ready",
    };

    const dateFormatter = new Intl.DateTimeFormat("pt-BR", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
    });

    const numberFormatter = new Intl.NumberFormat("pt-BR", {
        maximumFractionDigits: 3,
    });

    const columns = new Map();

    document.querySelectorAll("[data-kanban-column]").forEach((column) => {
        const stageId = Number(column.dataset.kanbanColumn);
        const tone = [...column.classList]
            .find((className) => className.startsWith("kanban-column--"))
            ?.replace("kanban-column--", "");

        columns.set(stageId, {
            element: column,
            tone,
            list: column.querySelector(`[data-kanban-list="${stageId}"]`),
            empty: column.querySelector(`[data-kanban-empty="${stageId}"]`),
            columnCount: column.querySelector(`[data-kanban-column-count="${stageId}"]`),
            dashboardCount: document.querySelector(`[data-kanban-count="${stageId}"]`),
        });
    });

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

    function formatDate(value) {
        if (!value) {
            return null;
        }

        // O Odoo envia "AAAA-MM-DD" ou "AAAA-MM-DD HH:MM:SS" (UTC).
        const date = new Date(String(value).replace(" ", "T") + (String(value).length > 10 ? "Z" : "T00:00:00"));
        return Number.isNaN(date.getTime()) ? String(value) : dateFormatter.format(date);
    }

    function formatNumber(value, suffix = "") {
        const number = Number(value);
        if (!number) {
            return null;
        }

        return `${numberFormatter.format(number)}${suffix}`;
    }

    // "Concluída / Demanda UN"; mostra só o que estiver preenchido.
    function formatQuantity(record) {
        const done = Number(record.receivedQuantity) || 0;
        const demand = Number(record.expectedQuantity) || 0;

        if (!done && !demand) {
            return null;
        }

        return `${numberFormatter.format(done)} / ${numberFormatter.format(demand)} ${record.uom || "UN"}`;
    }

    function createInfo(label, value) {
        const info = createElement("div", "beneficiamento-info");
        info.append(
            createElement("strong", "", label),
            createElement("span", "", value),
        );
        return info;
    }

    function createCard(record, column) {
        const card = createElement(
            "article",
            `picking-card beneficiamento-card beneficiamento-card--${column.tone || "pending"}`,
        );
        card.dataset.recordId = String(record.id);

        // Cabeçalho: nome e data de entrega da SO, como no kanban do Odoo.
        const header = createElement("div", "beneficiamento-card-header");
        const identification = createElement("div", "picking-identification");
        identification.append(
            createElement("strong", "", record.reference || "Sem referência"),
        );

        const deliveryDate = formatDate(record.deliveryDate);
        if (deliveryDate) {
            const date = createElement("span", "beneficiamento-card-date");
            date.append(
                createElement("small", "", "Entrega SO"),
                createElement("strong", "", deliveryDate),
            );
            header.append(identification, date);
        } else {
            header.append(identification);
        }

        const statuses = createElement("div", "beneficiamento-card-statuses");
        statuses.append(
            createElement(
                "span",
                `picking-status ${STATUS_CLASS_BY_TONE[column.tone] || "status-waiting"}`,
                String(record.stageName || "").toUpperCase(),
            ),
        );
        if (record.divergencia_peso_picking) {
            statuses.append(
                createElement("span", "picking-status beneficiamento-status-alert", "DIVERGÊNCIA DE PESO"),
            );
        }

        // Produtos de envio/retorno e o tratamento superficial (corpo do card no Odoo).
        const products = createElement("div", "beneficiamento-card-products");
        [
            ["Envio", record.productSend],
            ["Retorno", record.productReturn],
            ["Tratamento", record.treatment],
        ]
            .filter(([, value]) => value)
            .forEach(([label, value]) => products.append(createInfo(label, value)));

        const details = createElement("div", "beneficiamento-card-details");
        [
            ["Fornecedor", record.supplier],
            ["Picking de Origem", record.pickingName],
            ["Qtd Concluída / Demanda", formatQuantity(record)],
            ["Peso", formatNumber(record.weight, " kg")],
            ["Volumes", formatNumber(record.volumes)],
            ["Lote", record.lot],
            ["Batch", record.batch_name],
            ["Relatório", record.report_name],
        ]
            .filter(([, value]) => value)
            .forEach(([label, value]) => details.append(createInfo(label, value)));

        card.append(header, statuses);

        if (products.childElementCount > 0) {
            card.append(products);
        }

        if (details.childElementCount > 0) {
            card.append(details);
        }

        return card;
    }

    function renderBoard(records) {
        const recordsByStage = new Map(
            [...columns.keys()].map((stageId) => [stageId, []]),
        );

        records.forEach((record) => {
            recordsByStage.get(Number(record.stageId))?.push(record);
        });

        let total = 0;

        columns.forEach((column, stageId) => {
            const stageRecords = recordsByStage.get(stageId) || [];
            total += stageRecords.length;

            column.list?.replaceChildren(
                ...stageRecords.map((record) => createCard(record, column)),
            );
            column.empty?.classList.toggle("hidden", stageRecords.length > 0);

            const count = String(stageRecords.length);
            if (column.columnCount) {
                column.columnCount.textContent = count;
            }
            if (column.dashboardCount) {
                column.dashboardCount.textContent = count;
            }
        });

        const resultCount = document.getElementById("kanbanResultCount");
        if (resultCount) {
            resultCount.textContent = `${total} ${total === 1 ? "registro" : "registros"}`;
        }
    }

    // Em telas menores o kanban mostra uma coluna por vez; as caixas do
    // dashboard escolhem qual. Em telas largas as três ficam lado a lado
    // e a caixa apenas destaca a coluna correspondente.
    function selectStage(stageId) {
        columns.forEach((column, columnStageId) => {
            column.element.classList.toggle("is-active", columnStageId === stageId);
        });

        document.querySelectorAll("[data-kanban-stage]").forEach((button) => {
            const selected = Number(button.dataset.kanbanStage) === stageId;
            button.classList.toggle("active", selected);
            button.setAttribute("aria-pressed", String(selected));
        });
    }

    document.querySelectorAll("[data-kanban-stage]").forEach((button) => {
        button.addEventListener("click", () => {
            if (inventory.isActionInProgress()) {
                return;
            }
            selectStage(Number(button.dataset.kanbanStage));
        });
    });

    async function refreshRecords({ replaceRecords, showToast }) {
        const response = await fetch(
            `/api/inventario/pickings/refresh/${encodeURIComponent(STAGE_KEY)}`,
            {
                headers: { Accept: "application/json" },
                cache: "no-store",
            },
        );
        const data = await response.json().catch(() => null);

        if (!response.ok || !data || !Array.isArray(data.records)) {
            throw new Error(data?.detail || "Não foi possível atualizar o beneficiamento.");
        }

        replaceRecords(data.records);
        showToast("Registros atualizados.");
    }

    const firstStage = document.querySelector("[data-kanban-stage]");
    if (firstStage) {
        selectStage(Number(firstStage.dataset.kanbanStage));
    }

    inventory.configure({
        normalizeRecord: (record) => ({ ...record, stageId: Number(record.stageId) }),
        // Disparado na carga inicial, na pesquisa e no refresh.
        onRecordsReplaced: renderBoard,
        refreshRecords,
    });

    // Caso o controlador já tenha inicializado antes deste módulo.
    renderBoard(inventory.getRecords());
}());
