(function () {
    "use strict";
    // Módulo JS do beneficiamento: kanban com as etapas do modelo
    // "beneficiamento" (stage_id) e a tela do picking aberta ao clicar
    // em um card. Os registros continuam sendo carregados e pesquisados
    // pelo controlador compartilhado (AppInventory).

    const inventory = window.AppInventory;
    if (!inventory) {
        console.error("O controlador compartilhado do inventario não foi carregado.");
        return;
    }

    const STAGE_KEY = document.body.dataset.stageKey || "beneficiamento";

    // Parâmetro da URL com o beneficiamento aberto (permite voltar pelo navegador).
    const DETAIL_PARAM = "beneficiamento";

    // stage_id da Montagem de Carga: único estágio em que o Odoo exibe o alerta de qualidade.
    const QUALITY_ALERT_STAGE_ID = 2;

    // Cor do status de cada coluna, seguindo os status das outras etapas.
    const STATUS_CLASS_BY_TONE = {
        pending: "status-waiting",
        progress: "status-progress",
        completed: "status-ready",
    };

    const TONE_BY_STAGE_ID = {};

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

        TONE_BY_STAGE_ID[stageId] = tone;

        columns.set(stageId, {
            element: column,
            tone,
            list: column.querySelector(`[data-kanban-list="${stageId}"]`),
            empty: column.querySelector(`[data-kanban-empty="${stageId}"]`),
            columnCount: column.querySelector(`[data-kanban-column-count="${stageId}"]`),
            dashboardCount: document.querySelector(`[data-kanban-count="${stageId}"]`),
        });
    });

    const elements = {
        kanbanView: document.getElementById("beneficiamentoKanbanView"),
        detailView: document.getElementById("beneficiamentoDetailView"),
        detailCard: document.getElementById("beneficiamentoDetailCard"),
        detailBack: document.getElementById("beneficiamentoDetailBack"),
        mixForm: document.getElementById("mixMaterialForm"),
        mixInfo: document.getElementById("mixMaterialInfo"),
        mixSupplierList: document.getElementById("mixSupplierList"),
        mixSupplierEmpty: document.getElementById("mixSupplierEmpty"),
        mixItemList: document.getElementById("mixItemList"),
        mixItemsEmpty: document.getElementById("mixItemsEmpty"),
        mixItemsCounter: document.getElementById("mixItemsCounter"),
        mixSubmit: document.getElementById("mixMaterialSubmit"),
        weightForm: document.getElementById("weightForm"),
        weightInfo: document.getElementById("weightModalInfo"),
        weightInput: document.getElementById("weightInput"),
        doneQuantityInput: document.getElementById("doneQuantityInput"),
        doneQuantityUnit: document.getElementById("doneQuantityUnit"),
        doneQuantityHint: document.getElementById("doneQuantityHint"),
        weightSupplierHint: document.getElementById("weightSupplierHint"),
        volumesForm: document.getElementById("volumesForm"),
        volumesInfo: document.getElementById("volumesModalInfo"),
        volumesInput: document.getElementById("volumesInput"),
    };

    /* =========================================================
       UTILITÁRIOS
    ========================================================= */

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

    function formatVolumes(value) {
        const volumes = Number(value) || 0;
        return `${numberFormatter.format(volumes)} ${volumes === 1 ? "volume" : "volumes"}`;
    }

    function formatUnitQuantity(value, record) {
        return `${numberFormatter.format(Number(value) || 0)} ${record.uom || "UN"}`;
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

    function createStatuses(record) {
        const tone = TONE_BY_STAGE_ID[record.stageId];
        const statuses = createElement("div", "beneficiamento-card-statuses");

        statuses.append(
            createElement(
                "span",
                `picking-status ${STATUS_CLASS_BY_TONE[tone] || "status-waiting"}`,
                String(record.stageName || "").toUpperCase(),
            ),
        );

        if (record.divergencia_peso_picking) {
            statuses.append(
                createElement("span", "picking-status beneficiamento-status-alert", "DIVERGÊNCIA DE PESO"),
            );
        }

        return statuses;
    }

    async function requestJson(url, options = {}) {
        const response = await fetch(url, {
            cache: "no-store",
            ...options,
            headers: {
                Accept: "application/json",
                ...(options.body ? { "Content-Type": "application/json" } : {}),
                ...(options.headers || {}),
            },
        });
        const data = await response.json().catch(() => null);

        if (!response.ok) {
            throw new Error(data?.detail || `Erro na requisição (HTTP ${response.status}).`);
        }

        return data;
    }

    /* =========================================================
       KANBAN
    ========================================================= */

    function createCard(record, column) {
        const card = createElement(
            "article",
            `picking-card beneficiamento-card beneficiamento-card--clickable beneficiamento-card--${column.tone || "pending"}`,
        );
        card.dataset.recordId = String(record.id);
        card.tabIndex = 0;
        card.setAttribute("role", "button");
        card.setAttribute("aria-label", `Abrir o picking ${record.reference || ""}`);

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

        card.append(header, createStatuses(record));

        if (products.childElementCount > 0) {
            card.append(products);
        }

        if (details.childElementCount > 0) {
            card.append(details);
        }

        card.addEventListener("click", () => openDetail(record.id));
        card.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                openDetail(record.id);
            }
        });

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

    /* =========================================================
       PICKING (TELA DE DETALHE)
    ========================================================= */

    // Estado da tela aberta. "mode" é a escolha visual entre criar lote e
    // misturar material; volta a ser nula sempre que o picking é aberto.
    const detail = {
        recordId: null,
        mode: null,
    };

    function getDetailIdFromUrl() {
        const value = Number(new URLSearchParams(window.location.search).get(DETAIL_PARAM));
        return Number.isInteger(value) && value > 0 ? value : null;
    }

    function setDetailUrl(recordId, { replace = false } = {}) {
        const url = new URL(window.location.href);

        if (recordId) {
            url.searchParams.set(DETAIL_PARAM, String(recordId));
        } else {
            url.searchParams.delete(DETAIL_PARAM);
        }

        const state = { beneficiamentoId: recordId || null };
        if (replace) {
            window.history.replaceState(state, "", url);
        } else {
            window.history.pushState(state, "", url);
        }
    }

    function showView(recordId) {
        const showDetail = Boolean(recordId);

        elements.kanbanView?.classList.toggle("hidden", showDetail);
        elements.detailView?.classList.toggle("hidden", !showDetail);
        document.body.classList.toggle("beneficiamento-detail-open", showDetail);
        window.scrollTo({ top: 0 });
    }

    function openDetail(recordId, { updateUrl = true } = {}) {
        if (inventory.isActionInProgress()) {
            return;
        }

        const record = inventory.getRecord(recordId);
        if (!record) {
            inventory.showToast("Picking não encontrado no kanban.", "!");
            closeDetail({ updateUrl: true, replace: true });
            return;
        }

        detail.recordId = record.id;
        detail.mode = null;

        if (updateUrl) {
            setDetailUrl(record.id);
        }

        renderDetail();
        showView(record.id);
    }

    function closeDetail({ updateUrl = true, replace = false } = {}) {
        detail.recordId = null;
        detail.mode = null;

        if (updateUrl) {
            setDetailUrl(null, { replace });
        }

        showView(null);
    }

    function setDetailText(field, value) {
        const element = elements.detailCard?.querySelector(`[data-detail="${field}"]`);
        if (element) {
            element.textContent = value || "-";
        }
        return element;
    }

    // Botão de ação do picking. "hint" é a linha menor abaixo do rótulo
    // (valor atual ou o motivo de o botão estar desativado).
    function createDetailAction({ label, icon, className, wide = false, disabled = false, hint = null, onClick }) {
        const button = createElement(
            "button",
            `main-action ${className}${wide ? " beneficiamento-action--wide" : ""}`,
        );
        button.type = "button";
        button.disabled = disabled;
        button.innerHTML = AppIcons.svg(icon, "action-icon-small");

        const text = createElement("span", "beneficiamento-action-text");
        text.append(createElement("span", "beneficiamento-action-label", label));
        if (hint) {
            text.append(createElement("small", "beneficiamento-action-hint", hint));
        }
        button.append(text);

        if (onClick) {
            button.addEventListener("click", () => {
                if (!inventory.isActionInProgress()) {
                    onClick();
                }
            });
        }

        return button;
    }

    function chooseMode(mode) {
        detail.mode = mode;
        renderDetail();
    }

    function renderDetailActions(record) {
        const container = elements.detailCard?.querySelector('[data-detail="actions"]');
        if (!container) {
            return;
        }

        const hasBatch = Boolean(record.batch_id);

        // 1º passo: escolher entre criar lote e misturar material (apenas visual).
        if (!hasBatch && !detail.mode) {
            container.className = "beneficiamento-detail-actions beneficiamento-detail-actions--choice";
            container.replaceChildren(
                createDetailAction({
                    label: "CRIAR LOTE",
                    icon: "package",
                    className: "validation-action",
                    onClick: () => chooseMode("lote"),
                }),
                createDetailAction({
                    label: "MISTURAR MATERIAL",
                    icon: "layers",
                    className: "package-action",
                    onClick: () => chooseMode("misturar"),
                }),
            );
            return;
        }

        // 2º passo: ações do picking, finalizando com o botão escolhido.
        let finalAction;
        if (hasBatch) {
            finalAction = createDetailAction({
                label: `LOTE ${record.batch_name || ""} CRIADO`.replace(/\s+/g, " "),
                icon: "circleCheck",
                className: "validation-action",
                wide: true,
                disabled: true,
            });
        } else if (detail.mode === "lote") {
            finalAction = createDetailAction({
                label: "CRIAR LOTE",
                icon: "package",
                className: "validation-action",
                wide: true,
                onClick: () => createBatch(record),
            });
        } else {
            finalAction = createDetailAction({
                label: "MISTURAR MATERIAL",
                icon: "layers",
                className: "validation-action",
                wide: true,
                onClick: () => openMixMaterial(record),
            });
        }

        // No Odoo o alerta só aparece na Montagem de Carga e a etiqueta é
        // gerada a partir do batch (lote).
        const canOpenQualityAlert = Number(record.stageId) === QUALITY_ALERT_STAGE_ID;
        const canPrintLabel = hasBatch;

        container.className = "beneficiamento-detail-actions";
        container.replaceChildren(
            createDetailAction({
                label: "ADICIONAR PESO",
                icon: "scale",
                className: "photo-action",
                wide: true,
                hint: Number(record.weight) > 0 ? `Atual: ${formatNumber(record.weight, " kg")}` : null,
                onClick: () => openWeightModal(record),
            }),
            createDetailAction({
                label: "ADICIONAR VOLUME",
                icon: "package",
                className: "package-action",
                wide: true,
                hint: Number(record.volumes) > 0 ? `Atual: ${formatVolumes(record.volumes)}` : null,
                onClick: () => openVolumesModal(record),
            }),
            createDetailAction({
                label: "ALERTA DE QUALIDADE",
                icon: "alert",
                className: "quality-action",
                disabled: !canOpenQualityAlert,
                hint: canOpenQualityAlert ? null : "Disponível na Montagem de Carga",
                onClick: () => inventory.openQuality(record),
            }),
            createDetailAction({
                label: "IMPRIMIR ETIQUETA",
                icon: "print",
                className: "print-action",
                disabled: !canPrintLabel,
                hint: canPrintLabel ? null : "Crie o lote primeiro",
                onClick: () => printLabel(record),
            }),
            finalAction,
        );
    }

    function renderDetail() {
        const record = detail.recordId ? inventory.getRecord(detail.recordId) : null;
        if (!record || !elements.detailCard) {
            return;
        }

        const tone = TONE_BY_STAGE_ID[record.stageId] || "pending";
        elements.detailCard.className =
            `picking-card beneficiamento-card beneficiamento-detail-card beneficiamento-card--${tone}`;

        setDetailText("reference", record.reference);
        setDetailText("deliveryDate", formatDate(record.deliveryDate));
        setDetailText("pickingName", record.pickingName);
        setDetailText("supplier", record.supplier);
        setDetailText("expectedQuantity", formatUnitQuantity(record.expectedQuantity, record));
        setDetailText("receivedQuantity", formatUnitQuantity(record.receivedQuantity, record));
        setDetailText("productSend", record.productSend);
        setDetailText("productReturn", record.productReturn);
        setDetailText("treatment", record.treatment);
        setDetailText("weight", formatNumber(record.weight, " kg"));
        setDetailText("volumes", Number(record.volumes) > 0 ? formatVolumes(record.volumes) : null);
        setDetailText("lot", record.lot);
        setDetailText("batch", record.batch_name);

        // Destaca os blocos preenchidos pelas ações do picking.
        [
            ["weight", Number(record.weight) > 0],
            ["volumes", Number(record.volumes) > 0],
            ["batch", Boolean(record.batch_id)],
        ].forEach(([tile, filled]) => {
            elements.detailCard
                .querySelector(`[data-detail-tile="${tile}"]`)
                ?.classList.toggle("is-filled", filled);
        });

        elements.detailCard
            .querySelector('[data-detail="statuses"]')
            ?.replaceChildren(...createStatuses(record).childNodes);

        // Trilha de estágios: anteriores concluídos, atual destacado.
        const currentStageId = Number(record.stageId);
        elements.detailCard.querySelectorAll("[data-stage-step]").forEach((step) => {
            const stepId = Number(step.dataset.stageStep);
            step.classList.toggle("is-done", stepId < currentStageId);
            step.classList.toggle("is-current", stepId === currentStageId);
            if (stepId === currentStageId) {
                step.setAttribute("aria-current", "step");
            } else {
                step.removeAttribute("aria-current");
            }
        });

        renderDetailActions(record);
    }

    elements.detailBack?.addEventListener("click", () => {
        if (inventory.isActionInProgress()) {
            return;
        }

        // Volta pelo histórico quando o picking foi aberto a partir do kanban.
        if (window.history.state?.beneficiamentoId) {
            window.history.back();
        } else {
            closeDetail({ replace: true });
        }
    });

    window.addEventListener("popstate", () => {
        const recordId = getDetailIdFromUrl();

        if (recordId) {
            openDetail(recordId, { updateUrl: false });
        } else {
            closeDetail({ updateUrl: false });
        }
    });

    /* =========================================================
       AÇÕES NO ODOO
    ========================================================= */

    async function fetchRecords() {
        const data = await requestJson(
            `/api/inventario/pickings/refresh/${encodeURIComponent(STAGE_KEY)}`,
        );

        if (!data || !Array.isArray(data.records)) {
            throw new Error("Não foi possível atualizar o beneficiamento.");
        }

        return data.records;
    }

    async function refreshRecords({ replaceRecords, showToast }) {
        replaceRecords(await fetchRecords());
        showToast("Registros atualizados.");
    }

    // Recarrega o kanban após uma ação e mantém o picking aberto.
    async function reloadAfterAction() {
        try {
            inventory.replaceRecords(await fetchRecords());
        } catch (error) {
            console.error("Erro ao recarregar o beneficiamento:", error);
        }
    }

    // CRIAR LOTE: beneficiamento.action_create_batch.
    async function createBatch(record) {
        if (inventory.isActionInProgress()) {
            return;
        }

        const confirmed = await window.AppUI.confirmAction({
            kicker: "CRIAR LOTE",
            title: "CRIAR LOTE",
            text: `Deseja criar o lote do picking ${record.reference}?`,
            confirmLabel: "CRIAR LOTE",
        });

        if (!confirmed) {
            return;
        }

        try {
            await inventory.runAction(async () => {
                const data = await requestJson(
                    `/api/inventario/beneficiamentos/${record.id}/criar-lote`,
                    { method: "POST", body: "{}" },
                );

                await reloadAfterAction();
                inventory.showToast(`LOTE ${data.batch_name || ""} CRIADO COM SUCESSO`.replace(/\s+/g, " "));
            });
        } catch (error) {
            console.error("Erro ao criar o lote:", error);
            inventory.showToast(error.message || "Não foi possível criar o lote.", "!");
        }
    }

    /* =========================================================
       ADICIONAR PESO
       Grava peso e quantidade concluída; o Odoo move o registro
       para a Montagem de Carga.
    ========================================================= */

    const forms = {
        weightRecord: null,
        volumesRecord: null,
    };

    function openWeightModal(record) {
        forms.weightRecord = record;
        elements.weightForm?.reset();

        if (elements.weightInfo) {
            elements.weightInfo.textContent = [record.reference, record.productSend].filter(Boolean).join(" • ");
        }

        if (elements.weightInput) {
            elements.weightInput.value = Number(record.weight) > 0 ? String(record.weight) : "";
        }

        // Sem quantidade concluída, sugere a demanda (o mais comum no retorno).
        const doneQuantity = Number(record.receivedQuantity) > 0
            ? record.receivedQuantity
            : record.expectedQuantity;
        if (elements.doneQuantityInput) {
            elements.doneQuantityInput.value = Number(doneQuantity) > 0 ? String(doneQuantity) : "";
        }
        if (elements.doneQuantityUnit) {
            elements.doneQuantityUnit.textContent = `(${record.uom || "UN"})`;
        }
        if (elements.doneQuantityHint) {
            elements.doneQuantityHint.textContent =
                `Demanda: ${formatUnitQuantity(record.expectedQuantity, record)}`;
        }

        // Mesma regra do onchange do Odoo ao informar o peso.
        if (elements.weightSupplierHint) {
            elements.weightSupplierHint.textContent = record.supplier
                ? ""
                : "Este picking ainda não tem fornecedor. Ao salvar, será usado o fornecedor do último envio deste tratamento.";
            elements.weightSupplierHint.classList.toggle("hidden", Boolean(record.supplier));
        }

        window.AppUI.openModal("weightModal");
        window.setTimeout(() => elements.weightInput?.focus(), 50);
    }

    async function submitWeight(event) {
        event.preventDefault();

        const record = forms.weightRecord;
        if (!record || inventory.isActionInProgress()) {
            return;
        }

        const weight = Number(elements.weightInput?.value);
        const doneQuantityValue = elements.doneQuantityInput?.value.trim();
        const doneQuantity = doneQuantityValue === "" ? null : Number(doneQuantityValue);

        if (!(weight > 0)) {
            inventory.showToast("Informe um peso maior que zero.", "!");
            elements.weightInput?.focus();
            return;
        }

        if (doneQuantity !== null && !(doneQuantity >= 0)) {
            inventory.showToast("Informe uma quantidade concluída válida.", "!");
            elements.doneQuantityInput?.focus();
            return;
        }

        try {
            await inventory.runAction(async () => {
                const data = await requestJson(
                    `/api/inventario/beneficiamentos/${record.id}/peso`,
                    {
                        method: "POST",
                        body: JSON.stringify({ peso: weight, qtd_concluida: doneQuantity }),
                    },
                );

                window.AppUI.closeModal("weightModal");
                await reloadAfterAction();
                inventory.showToast(
                    data.supplier_suggested && data.supplier
                        ? `PESO REGISTRADO • FORNECEDOR ${data.supplier}`
                        : "PESO REGISTRADO COM SUCESSO",
                );
            });
        } catch (error) {
            console.error("Erro ao registrar o peso:", error);
            inventory.showToast(error.message || "Não foi possível registrar o peso.", "!");
        }
    }

    elements.weightForm?.addEventListener("submit", submitWeight);

    /* =========================================================
       ADICIONAR VOLUME
    ========================================================= */

    function openVolumesModal(record) {
        forms.volumesRecord = record;

        if (elements.volumesInfo) {
            elements.volumesInfo.textContent = [record.reference, record.productSend].filter(Boolean).join(" • ");
        }
        if (elements.volumesInput) {
            elements.volumesInput.value = String(Number(record.volumes) > 0 ? record.volumes : 1);
        }

        window.AppUI.openModal("volumesModal");
        window.setTimeout(() => elements.volumesInput?.select(), 50);
    }

    document.querySelectorAll("[data-volumes-step]").forEach((button) => {
        button.addEventListener("click", () => {
            if (!elements.volumesInput) {
                return;
            }
            const current = Math.trunc(Number(elements.volumesInput.value)) || 0;
            elements.volumesInput.value = String(Math.max(1, current + Number(button.dataset.volumesStep)));
        });
    });

    async function submitVolumes(event) {
        event.preventDefault();

        const record = forms.volumesRecord;
        if (!record || inventory.isActionInProgress()) {
            return;
        }

        const volumes = Number(elements.volumesInput?.value);
        if (!Number.isInteger(volumes) || volumes <= 0) {
            inventory.showToast("Informe uma quantidade inteira de volumes maior que zero.", "!");
            elements.volumesInput?.focus();
            return;
        }

        try {
            await inventory.runAction(async () => {
                await requestJson(
                    `/api/inventario/beneficiamentos/${record.id}/volumes`,
                    { method: "POST", body: JSON.stringify({ volumes }) },
                );

                window.AppUI.closeModal("volumesModal");
                await reloadAfterAction();
                inventory.showToast(`${formatVolumes(volumes).toUpperCase()} REGISTRADOS`);
            });
        } catch (error) {
            console.error("Erro ao registrar os volumes:", error);
            inventory.showToast(error.message || "Não foi possível registrar os volumes.", "!");
        }
    }

    elements.volumesForm?.addEventListener("submit", submitVolumes);

    /* =========================================================
       IMPRIMIR ETIQUETA
       O Odoo gera o documento para o IoT e o navegador o envia
       à impressora, como nas demais etapas.
    ========================================================= */

    async function printLabel(record) {
        try {
            await inventory.runAction(async () => {
                const data = await requestJson(
                    `/api/inventario/beneficiamentos/${record.id}/imprimir-etiqueta`,
                    { method: "POST", body: "{}" },
                );

                if (!data?.iot_url || !data?.payload) {
                    throw new Error("Resposta inválida do servidor para impressão.");
                }

                const iotResponse = await fetch(data.iot_url, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(data.payload),
                });

                if (!iotResponse.ok) {
                    const body = await iotResponse.json().catch(() => iotResponse.statusText);
                    throw new Error(`Erro IoT: ${iotResponse.status} - ${JSON.stringify(body)}`);
                }

                inventory.showToast(`ETIQUETA DO ${record.reference} ENVIADA PARA IMPRESSÃO`);
            });
        } catch (error) {
            console.error("Erro ao imprimir a etiqueta:", error);
            inventory.showToast(error.message || "Não foi possível imprimir a etiqueta.", "!");
        }
    }

    /* =========================================================
       MODAL MISTURAR MATERIAL (batch.wizard)
    ========================================================= */

    const mix = {
        record: null,
        suppliers: [],
        items: [],
        supplierId: null,
        selectedIds: new Set(),
    };

    function createMixOption({ type, name, value, checked, title, subtitle, badge }) {
        const option = createElement("label", "radio-option mix-option");
        const input = createElement("input");
        input.type = type;
        input.name = name;
        input.value = String(value);
        input.checked = checked;

        const text = createElement("span", "mix-option-text");
        text.append(createElement("strong", "", title));
        if (subtitle) {
            text.append(createElement("small", "", subtitle));
        }

        option.append(input, text);

        if (badge) {
            option.append(createElement("span", "mix-option-badge", badge));
        }

        return { option, input };
    }

    function updateMixSubmit() {
        const count = mix.selectedIds.size;

        if (elements.mixItemsCounter) {
            elements.mixItemsCounter.textContent =
                `(${count} ${count === 1 ? "selecionado" : "selecionados"})`;
        }

        if (elements.mixSubmit) {
            elements.mixSubmit.disabled = !mix.supplierId || count === 0;
        }
    }

    function renderMixItems() {
        const items = mix.items.filter((item) => item.supplier_id === mix.supplierId);

        elements.mixItemList?.replaceChildren(
            ...items.map((item) => {
                const subtitle = [
                    item.pickingName,
                    item.productSend,
                    formatNumber(item.weight, " kg"),
                    item.batch_name ? `Batch ${item.batch_name}` : null,
                ].filter(Boolean).join(" · ");

                const { option, input } = createMixOption({
                    type: "checkbox",
                    name: "mixItem",
                    value: item.id,
                    checked: mix.selectedIds.has(item.id),
                    title: item.reference,
                    subtitle,
                    badge: item.current ? "ESTE PICKING" : null,
                });

                input.addEventListener("change", () => {
                    if (input.checked) {
                        mix.selectedIds.add(item.id);
                    } else {
                        mix.selectedIds.delete(item.id);
                    }
                    updateMixSubmit();
                });

                return option;
            }),
        );

        if (elements.mixItemsEmpty) {
            elements.mixItemsEmpty.textContent = mix.supplierId
                ? "Nenhum item disponível para este fornecedor."
                : "Selecione um fornecedor para ver os itens.";
            elements.mixItemsEmpty.classList.toggle("hidden", items.length > 0);
        }

        updateMixSubmit();
    }

    function selectMixSupplier(supplierId) {
        mix.supplierId = supplierId;

        // Ao trocar de fornecedor, só o picking aberto continua pré-selecionado.
        mix.selectedIds = new Set(
            mix.items
                .filter((item) => item.current && item.supplier_id === supplierId)
                .map((item) => item.id),
        );

        renderMixItems();
    }

    function renderMixSuppliers() {
        elements.mixSupplierList?.replaceChildren(
            ...mix.suppliers.map((supplier) => {
                const { option, input } = createMixOption({
                    type: "radio",
                    name: "mixSupplier",
                    value: supplier.id,
                    checked: supplier.id === mix.supplierId,
                    title: supplier.name || "Sem nome",
                    subtitle: `${supplier.itemCount} ${supplier.itemCount === 1 ? "item" : "itens"}`,
                });

                input.addEventListener("change", () => {
                    if (input.checked) {
                        selectMixSupplier(supplier.id);
                    }
                });

                return option;
            }),
        );

        elements.mixSupplierEmpty?.classList.toggle("hidden", mix.suppliers.length > 0);
    }

    async function openMixMaterial(record) {
        if (inventory.isActionInProgress()) {
            return;
        }

        try {
            await inventory.runAction(async () => {
                const data = await requestJson(
                    `/api/inventario/beneficiamentos/${record.id}/misturar-material`,
                );

                mix.record = record;
                mix.suppliers = Array.isArray(data.suppliers) ? data.suppliers : [];
                mix.items = Array.isArray(data.items) ? data.items : [];

                const currentSupplier = mix.suppliers.find(
                    (supplier) => supplier.id === data.current_supplier_id,
                );

                if (elements.mixInfo) {
                    elements.mixInfo.textContent =
                        `Picking ${record.reference}. Escolha o fornecedor e os itens que serão misturados no mesmo lote.`;
                }

                selectMixSupplier(currentSupplier ? currentSupplier.id : null);
                renderMixSuppliers();

                window.AppUI.openModal("mixMaterialModal");
            });
        } catch (error) {
            console.error("Erro ao abrir o misturar material:", error);
            inventory.showToast(error.message || "Não foi possível carregar os itens para misturar.", "!");
        }
    }

    async function submitMixMaterial(event) {
        event.preventDefault();

        if (inventory.isActionInProgress() || !mix.supplierId || mix.selectedIds.size === 0) {
            return;
        }

        try {
            await inventory.runAction(async () => {
                const data = await requestJson(
                    "/api/inventario/beneficiamentos/misturar-material",
                    {
                        method: "POST",
                        body: JSON.stringify({
                            fornecedor_id: mix.supplierId,
                            beneficiamento_ids: [...mix.selectedIds],
                        }),
                    },
                );

                window.AppUI.closeModal("mixMaterialModal");
                await reloadAfterAction();
                inventory.showToast(`LOTE ${data.batch_name || ""} CRIADO COM SUCESSO`.replace(/\s+/g, " "));
            });
        } catch (error) {
            console.error("Erro ao misturar material:", error);
            inventory.showToast(error.message || "Não foi possível misturar o material.", "!");
        }
    }

    elements.mixForm?.addEventListener("submit", submitMixMaterial);

    /* =========================================================
       INICIALIZAÇÃO
    ========================================================= */

    function handleRecordsReplaced(records) {
        renderBoard(records);

        // Mantém a tela do picking atualizada após uma ação ou refresh.
        if (detail.recordId) {
            renderDetail();
        }
    }

    const firstStage = document.querySelector("[data-kanban-stage]");
    if (firstStage) {
        selectStage(Number(firstStage.dataset.kanbanStage));
    }

    inventory.configure({
        normalizeRecord: (record) => ({ ...record, stageId: Number(record.stageId) }),
        // Disparado na carga inicial, na pesquisa e no refresh.
        onRecordsReplaced: handleRecordsReplaced,
        onInitialized: () => {
            const recordId = getDetailIdFromUrl();
            if (recordId) {
                openDetail(recordId, { updateUrl: false });
            }
        },
        refreshRecords,
        // Alerta de qualidade: usa o modal do base.js, mas cria o alerta pelo
        // beneficiamento (action_quality_alert preenche produto, lote, PV etc.).
        qualityAlertEndpoint: (record) => `/api/inventario/beneficiamentos/${record.id}/alerta-qualidade`,
    });

    // Caso o controlador já tenha inicializado antes deste módulo.
    renderBoard(inventory.getRecords());
}());
