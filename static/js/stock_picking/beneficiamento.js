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

    // stage_id da Montagem de Carga.
    const MONTAGEM_CARGA_STAGE_ID = 2;

    // Único estágio em que o Odoo exibe o alerta de qualidade (Montagem de Carga).
    const QUALITY_ALERT_STAGE_ID = MONTAGEM_CARGA_STAGE_ID;

    // stage_id de "Liberado Para Faturar": o beneficiamento já foi concluído (validado).
    const RELEASED_STAGE_ID = 3;

    // Lotes (batch) com etiqueta impressa nesta sessão. A etiqueta é do lote, então
    // todos os itens misturados no mesmo batch compartilham a impressão. Limpo no login.
    const PRINTED_LABELS_STORAGE_KEY = "app_logistica:beneficiamento:etiquetasImpressas";

    // Relatórios (report_id) com o PDF baixado nesta sessão. Limpo no login.
    const DOWNLOADED_REPORTS_STORAGE_KEY = "app_logistica:beneficiamento:relatoriosBaixados";

    // Ícones usados só nesta etapa (mesmo traço dos ícones do base.js).
    const LOCAL_ICON_PATHS = {
        report: '<path d="M7 3.5h7l4 4v13H7z"/><path d="M14 3.5v4h4M9.8 12h5.4M9.8 15.5h5.4"/>',
    };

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
        selectionForm: document.getElementById("supplierItemsForm"),
        selectionKicker: document.getElementById("supplierItemsKicker"),
        selectionTitle: document.getElementById("supplierItemsTitle"),
        selectionInfo: document.getElementById("supplierItemsInfo"),
        selectionSupplierList: document.getElementById("supplierItemsSupplierList"),
        selectionSupplierEmpty: document.getElementById("supplierItemsSupplierEmpty"),
        selectionItemsLabel: document.getElementById("supplierItemsItemsLabel"),
        selectionItemList: document.getElementById("supplierItemsItemList"),
        selectionItemsEmpty: document.getElementById("supplierItemsItemsEmpty"),
        selectionItemsCounter: document.getElementById("supplierItemsCounter"),
        selectionSubmit: document.getElementById("supplierItemsSubmit"),
        selectionWeightWarning: document.getElementById("supplierItemsWeightWarning"),
        selectionWeightWarningList: document.getElementById("supplierItemsWeightWarningList"),
        printOptionsForm: document.getElementById("printOptionsForm"),
        printOptionsInfo: document.getElementById("printOptionsInfo"),
        printOptionReport: document.getElementById("printOptionReport"),
        printOptionReportHint: document.getElementById("printOptionReportHint"),
        printOptionLabel: document.getElementById("printOptionLabel"),
        printOptionsSubmit: document.getElementById("printOptionsSubmit"),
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

    function iconSvg(name, className = "") {
        if (LOCAL_ICON_PATHS[name]) {
            return `<svg class="ui-icon ${className}" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${LOCAL_ICON_PATHS[name]}</svg>`;
        }
        return AppIcons.svg(name, className);
    }

    /* Conjuntos de ids guardados na sessão do navegador. */
    function readStoredIds(key) {
        try {
            const stored = JSON.parse(window.sessionStorage.getItem(key));
            return new Set(Array.isArray(stored) ? stored.map(Number) : []);
        } catch (error) {
            return new Set();
        }
    }

    function addStoredId(key, id) {
        const ids = readStoredIds(key);
        ids.add(Number(id));

        try {
            window.sessionStorage.setItem(key, JSON.stringify([...ids]));
        } catch (error) {
            console.warn("Não foi possível salvar o progresso do beneficiamento na sessão:", error);
        }
    }

    // Etiqueta impressa: por batch (itens misturados compartilham a etiqueta).
    function hasPrintedLabel(record) {
        return Boolean(record.batch_id) && readStoredIds(PRINTED_LABELS_STORAGE_KEY).has(Number(record.batch_id));
    }

    function markLabelPrinted(record) {
        addStoredId(PRINTED_LABELS_STORAGE_KEY, record.batch_id);
    }

    // PDF baixado: por relatório (subcontratado.consolidado).
    function hasDownloadedReport(record) {
        return Boolean(record.report_id) && readStoredIds(DOWNLOADED_REPORTS_STORAGE_KEY).has(Number(record.report_id));
    }

    function markReportDownloaded(record) {
        addStoredId(DOWNLOADED_REPORTS_STORAGE_KEY, record.report_id);
    }

    /* Balanço do botão de imprimir: mesmo comportamento do recebimento qualidade
       (classe "print-action-shaking" do base.css a cada 2 segundos até imprimir). */
    function triggerPrintButtonShake(button) {
        if (!button || button.disabled || button.dataset.printButtonPrinted === "true") {
            return;
        }

        button.classList.remove("print-action-shaking");
        void button.offsetWidth;
        button.classList.add("print-action-shaking");

        window.setTimeout(() => {
            button.classList.remove("print-action-shaking");
        }, 700);
    }

    function stopPrintButtonAttention(button) {
        if (!button || !button.dataset.printButtonShakeTimer) {
            return;
        }

        window.clearInterval(Number(button.dataset.printButtonShakeTimer));
        delete button.dataset.printButtonShakeTimer;
        button.classList.remove("print-action-shaking");
    }

    function startPrintButtonAttention(button) {
        if (!button || button.dataset.printButtonPrinted === "true" || button.dataset.printButtonShakeTimer) {
            return;
        }

        button.dataset.printButtonShakeTimer = String(
            window.setInterval(() => {
                if (!button.isConnected || button.dataset.printButtonPrinted === "true") {
                    stopPrintButtonAttention(button);
                    return;
                }

                triggerPrintButtonShake(button);
            }, 2000),
        );
    }

    function markPrintButtonPrinted(button) {
        if (!button) {
            return;
        }

        button.dataset.printButtonPrinted = "true";
        stopPrintButtonAttention(button);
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
       ABAS DO PICKING (Consultar Beneficiamento + Follow-Up)
       Mesmas abas das outras etapas, no topo do card. O Follow-Up usa o
       picking de origem (stock.picking); a consulta usa o beneficiamento.
    ========================================================= */

    // Registro no formato que o chat do base.js espera (id = stock.picking).
    // Com pedido de venda, a aba abre o follow-up do pedido; sem, o chatter.
    function toPickingChatRecord(record) {
        return {
            id: record.picking_id,
            pv: record.pickingName || record.reference,
            reference: record.pickingName || record.reference,
            product: record.productSend || "",
            pedido_venda_id: record.saleOrderId || null,
            pedido_venda_name: record.saleOrderName || null,
        };
    }

    function createPickingTab({ className, icon, label, ariaLabel, onClick }) {
        const tab = createElement("button", className);
        tab.type = "button";
        tab.title = ariaLabel;
        tab.setAttribute("aria-label", ariaLabel);
        tab.innerHTML = `${iconSvg(icon, "action-icon-small")}<span class="chat-tab-label">${label}</span>`;
        tab.addEventListener("click", (event) => {
            // No kanban o card inteiro abre o picking: a aba não deve abrir junto.
            event.stopPropagation();
            onClick();
        });
        tab.addEventListener("keydown", (event) => event.stopPropagation());
        return tab;
    }

    // "compact": no card estreito do kanban o rótulo da consulta é abreviado.
    function createPickingTabs(record, { compact = false } = {}) {
        const tabs = createElement("div", "card-tabs");

        if (!record.picking_id) {
            return tabs;
        }

        tabs.append(
            // Consultar Beneficiamento à esquerda do Follow-Up, como no recebimento
            // qualidade. Disponível em todos os estágios.
            createPickingTab({
                className: "chat-tab beneficiamento-tab",
                icon: "screw",
                label: compact ? "Consultar" : "Consultar Beneficiamento",
                ariaLabel: "Consultar beneficiamento do registro",
                onClick: () => openConsultBeneficiamentoModal(record),
            }),
            createPickingTab({
                className: "chat-tab",
                icon: "chat",
                label: "Follow-Up",
                ariaLabel: "Abrir chat do registro",
                onClick: () => inventory.openChat(toPickingChatRecord(record)),
            }),
        );

        return tabs;
    }

    /* =========================================================
       MODAL CONSULTAR BENEFICIAMENTO
       Mesmo visual do recebimento qualidade, com a consulta do beneficiamento.
    ========================================================= */

    function renderConsultMessage(text) {
        const body = document.getElementById("beneficiamentoBody");
        if (!body) {
            return;
        }
        body.replaceChildren(createElement("div", "beneficiamento-message", text));
    }

    function renderConsultFields(fields) {
        const body = document.getElementById("beneficiamentoBody");
        if (!body) {
            return;
        }
        if (!fields.length) {
            renderConsultMessage("Nenhuma informação de beneficiamento para este registro.");
            return;
        }

        // Cada campo vira um bloco; o texto é quebrado nas linhas originais do Odoo
        // e as linhas "Rótulo: valor" viram pares. Tudo com textContent (sem HTML).
        const sections = fields.map((field) => {
            const section = createElement("div", "beneficiamento-section");

            // O campo "message" não recebe título: o cabeçalho do modal já identifica a consulta.
            if (field.name !== "message") {
                section.append(createElement("span", "modal-kicker beneficiamento-section-title", field.label));
            }

            String(field.value ?? "")
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean)
                .forEach((line) => {
                    const pair = line.match(/^([^:]{2,80}):\s*(.+)$/);
                    if (pair) {
                        const row = createElement("div", "beneficiamento-row");
                        row.append(
                            createElement("span", "beneficiamento-row-label", pair[1].trim()),
                            createElement("span", "beneficiamento-row-value", pair[2].trim()),
                        );
                        section.append(row);
                    } else {
                        section.append(createElement("p", "beneficiamento-text", line));
                    }
                });

            return section;
        });

        body.replaceChildren(...sections);
    }

    async function openConsultBeneficiamentoModal(record) {
        const info = document.getElementById("beneficiamentoInfo");
        if (info) {
            info.textContent = `${record.pickingName || record.reference || ""} • ${record.productSend || ""}`;
        }
        renderConsultMessage("Consultando beneficiamento...");
        window.AppUI.openModal("beneficiamentoModal");

        try {
            const data = await requestJson(
                // Consulta do próprio beneficiamento (botão "Consulte" do Odoo),
                // não a ação 1891 do picking, que é a do recebimento qualidade.
                `/api/inventario/beneficiamentos/${record.id}/consultar`,
                { method: "POST" },
            );

            const title = document.getElementById("beneficiamentoTitle");
            if (title && data?.action_name) {
                title.textContent = String(data.action_name).toUpperCase();
            }

            const fields = Array.isArray(data?.fields) ? data.fields : [];
            if (!fields.length && data?.message) {
                renderConsultMessage(data.message);
            } else {
                renderConsultFields(fields);
            }
        } catch (error) {
            console.error("Erro ao consultar beneficiamento:", error);
            renderConsultMessage(error.message || "Não foi possível consultar o beneficiamento.");
        }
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
            ["Pedido de Venda", record.saleOrderName],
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

        card.append(createPickingTabs(record, { compact: true }), header, createStatuses(record));

        if (products.childElementCount > 0) {
            card.append(products);
        }

        if (details.childElementCount > 0) {
            card.append(details);
        }

        // Correção de peso solicitada: faixa diagonal no canto do card, no
        // mesmo estilo da tarja de estoque do recebimento qualidade.
        if (record.correctionRequested) {
            const banner = createElement("div", "correction-diagonal-banner");
            banner.innerHTML = `${iconSvg("tool")}<span>CORREÇÃO DE PESO</span>`;
            banner.setAttribute("aria-label", "Correção de peso solicitada");

            const bannerClip = createElement("div", "correction-diagonal-clip");
            bannerClip.append(banner);
            card.classList.add("has-correction-banner");
            card.append(bannerClip);
        }

        // Só o clique do usuário espera ações em andamento; a abertura pela URL
        // (link direto, voltar/avançar) não pode ser barrada pela carga inicial
        // do base.js (ex.: causas do alerta de qualidade).
        const openFromCard = () => {
            if (!inventory.isActionInProgress()) {
                openDetail(record.id);
            }
        };

        card.addEventListener("click", openFromCard);
        card.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                openFromCard();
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

    // Estado da tela aberta.
    const detail = {
        recordId: null,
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
        const record = inventory.getRecord(recordId);
        if (!record) {
            inventory.showToast("Picking não encontrado no kanban.", "!");
            closeDetail({ updateUrl: true, replace: true });
            return;
        }

        detail.recordId = record.id;

        if (updateUrl) {
            setDetailUrl(record.id);
        }

        renderDetail();
        showView(record.id);
    }

    function closeDetail({ updateUrl = true, replace = false } = {}) {
        detail.recordId = null;
        elements.detailCard?.querySelectorAll("[data-print-button-shake-timer]").forEach(stopPrintButtonAttention);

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
        button.innerHTML = iconSvg(icon, "action-icon-small");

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

    // Alerta de qualidade (o Odoo só o exibe na Montagem de Carga). Ocupa a
    // linha inteira, exceto quando divide a linha com outro botão.
    function createQualityAlertAction(record, wide) {
        return createDetailAction({
            label: "ALERTA DE QUALIDADE",
            icon: "alert",
            className: "quality-action",
            wide,
            onClick: () => inventory.openQuality(record),
        });
    }

    // Há divergência de peso a corrigir (campo divergencia_peso_picking do Odoo)?
    function needsWeightCorrection(record) {
        return Boolean(record.divergencia_peso_picking) && !record.correctionRequested;
    }

    // Linha do alerta de qualidade: com divergência de peso, divide a linha
    // com "SOLICITAR CORREÇÃO DE PESO"; sem divergência, ocupa a linha inteira.
    function createQualityActions(record) {
        if (!needsWeightCorrection(record)) {
            return [createQualityAlertAction(record, true)];
        }

        const correctionButton = createDetailAction({
            label: "SOLICITAR CORREÇÃO DE PESO",
            icon: "tool",
            className: "correction-action",
            onClick: () => requestWeightCorrection(record),
        });

        // Mesmo balanço do IMPRIMIR ETIQUETA: a correção é o próximo passo.
        startPrintButtonAttention(correctionButton);

        return [createQualityAlertAction(record, false), correctionButton];
    }

    // Fases do picking (na ordem do processo no Odoo):
    //   1. sem lote ............ peso, volume, alerta (só na Montagem de Carga)
    //                            e "criar lote ou misturar material"
    //   2. lote criado ......... alerta de qualidade + gerar relatório
    //   3. relatório gerado .... alerta | imprimir etiqueta (etiqueta e PDF do relatório)
    //                            + concluído (liberado depois de imprimir e baixar o PDF)
    //   4. Liberado p/ Faturar . beneficiamento concluído
    function renderDetailActions(record) {
        const container = elements.detailCard?.querySelector('[data-detail="actions"]');
        if (!container) {
            return;
        }

        // O balanço (etiqueta e correção de peso) usa um intervalo; encerra antes de trocar os botões.
        container.querySelectorAll("[data-print-button-shake-timer]").forEach(stopPrintButtonAttention);

        const setActions = (actions, modifier = "") => {
            container.className = `beneficiamento-detail-actions${modifier ? ` beneficiamento-detail-actions--${modifier}` : ""}`;
            container.replaceChildren(...actions);
        };

        // 4. Liberado Para Faturar: só resta criar o rascunho da fatura. Depois
        // de criado, o processo continua no Odoo (o botão reabre o link).
        if (Number(record.stageId) === RELEASED_STAGE_ID) {
            setActions([
                record.invoiceId
                    ? createDetailAction({
                        label: "CONTINUAR NO ODOO",
                        icon: "circleCheck",
                        className: "validation-action",
                        wide: true,
                        hint: `Rascunho da fatura criado${record.invoiceName ? ` • ${record.invoiceName}` : ""}`,
                        onClick: () => openInvoiceDraftModal(record.invoiceUrl || record.odooUrl),
                    })
                    : createDetailAction({
                        label: "CRIAR RASCUNHO DA FATURA",
                        icon: "report",
                        className: "validation-action",
                        wide: true,
                        onClick: () => createInvoiceDraft(record),
                    }),
            ]);
            return;
        }

        // 3. Relatório gerado: imprimir a etiqueta e baixar o PDF do relatório
        // (mesmo modal) liberam o CONCLUÍDO.
        if (record.report_id) {
            const printed = hasPrintedLabel(record);
            const downloaded = hasDownloadedReport(record);
            const pending = [
                printed ? null : "imprimir a etiqueta",
                downloaded ? null : "baixar o PDF",
            ].filter(Boolean);

            const printButton = createDetailAction({
                label: "IMPRIMIR ETIQUETA",
                icon: "print",
                className: "print-action",
                hint: pending.length ? `Falta ${pending.join(" e ")}` : "Etiqueta e PDF concluídos",
            });
            printButton.addEventListener("click", () => {
                if (!inventory.isActionInProgress()) {
                    openPrintOptionsModal(record, printButton);
                }
            });

            // O balanço continua enquanto faltar a etiqueta ou o PDF.
            if (pending.length) {
                startPrintButtonAttention(printButton);
            } else {
                markPrintButtonPrinted(printButton);
            }

            // Sem divergência, a etiqueta divide a linha com o alerta; com
            // divergência, o alerta divide com a correção e a etiqueta desce.
            const qualityActions = needsWeightCorrection(record)
                ? createQualityActions(record)
                : [createQualityAlertAction(record, false)];
            if (qualityActions.length > 1) {
                printButton.classList.add("beneficiamento-action--wide");
            }

            setActions([
                ...qualityActions,
                printButton,
                createDetailAction({
                    label: "CONCLUÍDO",
                    icon: "check",
                    className: "validation-action",
                    wide: true,
                    disabled: pending.length > 0,
                    hint: record.report_name ? `Relatório ${record.report_name}` : null,
                    onClick: () => concludeBeneficiamento(record),
                }),
            ]);
            return;
        }

        // 2. Lote criado: alerta de qualidade e gerar o relatório.
        if (record.batch_id) {
            setActions([
                ...createQualityActions(record),
                createDetailAction({
                    label: "GERAR RELATÓRIO",
                    icon: "report",
                    className: "package-action",
                    wide: true,
                    onClick: () => openSelectionModal("relatorio", record),
                }),
            ]);
            return;
        }

        // 1. Sem lote: alerta (só na Montagem de Carga, como no Odoo) e, por
        // último, CRIAR LOTE ou MISTURAR MATERIAL. Peso e volumes são editados
        // direto nos campos da tela.
        const actions = [];

        if (Number(record.stageId) === QUALITY_ALERT_STAGE_ID) {
            actions.push(...createQualityActions(record));
        }

        // Lote travado sem peso ou com divergência de peso (no Odoo o
        // action_create_batch também recusa). Sem peso, o aviso é o do peso;
        // com peso e divergência, primeiro é preciso solicitar a correção.
        const missingWeight = !(Number(record.weight) > 0);
        const weightDivergence = Boolean(record.divergencia_peso_picking);
        const batchLocked = missingWeight || weightDivergence;
        let lockHint = null;
        if (missingWeight) {
            lockHint = "É preciso adicionar o peso primeiro";
        } else if (weightDivergence) {
            lockHint = record.correctionRequested ? "Aguardando a correção do peso" : "Solicite a correção do peso primeiro";
        }

        // Dois caminhos na mesma linha, separados por "ou".
        const batchRow = createElement("div", "beneficiamento-or-row");
        batchRow.append(
            createDetailAction({
                label: "CRIAR LOTE",
                icon: "package",
                className: "validation-action",
                disabled: batchLocked,
                hint: lockHint,
                onClick: () => createBatch(record),
            }),
            createElement("span", "beneficiamento-or-label", "ou"),
            createDetailAction({
                label: "MISTURAR MATERIAL",
                icon: "layers",
                className: "package-action",
                disabled: batchLocked,
                hint: lockHint,
                onClick: () => openSelectionModal("misturar", record),
            }),
        );
        actions.push(batchRow);

        setActions(actions);
    }

    function renderDetail() {
        const record = detail.recordId ? inventory.getRecord(detail.recordId) : null;
        if (!record || !elements.detailCard) {
            return;
        }

        const tone = TONE_BY_STAGE_ID[record.stageId] || "pending";
        elements.detailCard.className =
            `picking-card beneficiamento-card beneficiamento-detail-card beneficiamento-card--${tone}`;

        // Correção de peso solicitada: mesma tarja da separação (o picking fica
        // apagado e travado até o peso ser corrigido no Odoo).
        elements.detailCard.classList.toggle("correction-requested", Boolean(record.correctionRequested));
        window.AppTarja.set(elements.detailCard, record.correctionRequested ? "correction" : null);

        // Abas no topo do card, como nas outras etapas.
        elements.detailCard.querySelector(":scope > .card-tabs")?.remove();
        elements.detailCard.prepend(createPickingTabs(record));

        renderInlineFields(record);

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

    /* =========================================================
       CAMPOS EDITÁVEIS (quantidade concluída, peso e volumes)
       Clique no valor para editar; Enter (ou ✓) grava no Odoo e
       Esc (ou ✕) cancela. Só até gerar o relatório.
    ========================================================= */

    const INLINE_FIELDS = {
        receivedQuantity: {
            endpoint: (record) => `/api/inventario/beneficiamentos/${record.id}/quantidade-concluida`,
            payload: (value) => ({ qtd_concluida: value }),
            current: (record) => Number(record.receivedQuantity) || 0,
            inputValue: (record) => String(Number(record.receivedQuantity) || 0),
            unit: (record) => record.uom || "UN",
            validate: (value) => (value >= 0 ? null : "Informe uma quantidade concluída válida."),
            successMessage: (value, record) => `QUANTIDADE CONCLUÍDA ATUALIZADA: ${formatUnitQuantity(value, record)}`,
            errorMessage: "Não foi possível gravar a quantidade concluída.",
        },
        // Gravar o peso move o registro para a Montagem de Carga e, sem fornecedor,
        // preenche o do último envio do tratamento (regra do onchange do Odoo).
        weight: {
            endpoint: (record) => `/api/inventario/beneficiamentos/${record.id}/peso`,
            payload: (value) => ({ peso: value }),
            current: (record) => Number(record.weight) || 0,
            inputValue: (record) => (Number(record.weight) > 0 ? String(record.weight) : ""),
            unit: () => "kg",
            validate: (value) => (value > 0 ? null : "Informe um peso maior que zero."),
            successMessage: (value, record, data) => (data?.supplier_suggested && data?.supplier
                ? `PESO REGISTRADO • FORNECEDOR ${data.supplier}`
                : `PESO ATUALIZADO: ${formatNumber(value, " kg")}`),
            errorMessage: "Não foi possível gravar o peso.",
        },
        volumes: {
            endpoint: (record) => `/api/inventario/beneficiamentos/${record.id}/volumes`,
            payload: (value) => ({ volumes: value }),
            current: (record) => Number(record.volumes) || 0,
            inputValue: (record) => (Number(record.volumes) > 0 ? String(record.volumes) : ""),
            unit: () => "vol.",
            validate: (value) => (Number.isInteger(value) && value > 0
                ? null
                : "Informe uma quantidade inteira de volumes maior que zero."),
            successMessage: (value) => `${formatVolumes(value).toUpperCase()} REGISTRADOS`,
            errorMessage: "Não foi possível gravar os volumes.",
        },
    };

    const inlineEditors = [];

    function canEditInlineFields(record) {
        return Boolean(record)
            && Number(record.stageId) !== RELEASED_STAGE_ID
            && !record.report_id
            && !record.correctionRequested;
    }

    function setInlineEditing(editor, editing) {
        editor.trigger?.classList.toggle("hidden", editing);
        editor.form?.classList.toggle("hidden", !editing);
    }

    // Cor da caixa de cada campo editável:
    //   vermelho (is-empty) ... ainda não preenchido
    //   amarelo (is-warning) .. peso com divergência, precisa de correção
    //   verde (is-ok) ......... preenchido / peso sem divergência
    function getFieldState(field, record) {
        switch (field) {
            case "weight":
                if (!(Number(record.weight) > 0)) {
                    return "empty";
                }
                return record.divergencia_peso_picking ? "warning" : "ok";
            case "receivedQuantity":
                return Number(record.receivedQuantity) > 0 ? "ok" : "empty";
            case "volumes":
                return Number(record.volumes) > 0 ? "ok" : "empty";
            case "supplier":
                return record.supplier_id ? "ok" : "empty";
            default:
                return null;
        }
    }

    function setFieldState(tile, state) {
        tile.classList.toggle("is-empty", state === "empty");
        tile.classList.toggle("is-warning", state === "warning");
        tile.classList.toggle("is-ok", state === "ok");
    }

    function renderInlineFields(record) {
        const editable = canEditInlineFields(record);

        inlineEditors.forEach((editor) => {
            editor.tile.classList.toggle("is-editable", editable);
            setFieldState(editor.tile, getFieldState(editor.field, record));
            if (editor.trigger) {
                editor.trigger.disabled = !editable;
                editor.trigger.title = editable ? "Clique para editar" : "Não pode mais ser alterado";
            }
            // Qualquer atualização da tela encerra a edição em andamento.
            setInlineEditing(editor, false);
        });

        if (supplierPicker.tile) {
            supplierPicker.tile.classList.toggle("is-editable", editable);
            setFieldState(supplierPicker.tile, getFieldState("supplier", record));
            if (supplierPicker.trigger) {
                supplierPicker.trigger.disabled = !editable;
                supplierPicker.trigger.title = editable ? "Clique para escolher o fornecedor" : "Não pode mais ser alterado";
            }
            closeSupplierPicker({ focusTrigger: false });
        }
    }

    function openInlineEdit(editor) {
        const record = detail.recordId ? inventory.getRecord(detail.recordId) : null;
        if (!canEditInlineFields(record) || inventory.isActionInProgress() || !editor.input) {
            return;
        }

        // Um campo em edição por vez.
        inlineEditors.forEach((other) => other !== editor && setInlineEditing(other, false));
        closeSupplierPicker({ focusTrigger: false });

        editor.input.value = editor.config.inputValue(record);
        if (editor.unit) {
            editor.unit.textContent = editor.config.unit(record);
        }

        setInlineEditing(editor, true);
        editor.input.focus();
        editor.input.select();
    }

    function cancelInlineEdit(editor) {
        setInlineEditing(editor, false);
        editor.trigger?.focus();
    }

    async function saveInlineEdit(event, editor) {
        event.preventDefault();

        const record = detail.recordId ? inventory.getRecord(detail.recordId) : null;
        if (!record || inventory.isActionInProgress()) {
            return;
        }

        const rawValue = editor.input?.value.trim() ?? "";
        const value = Number(rawValue);
        const invalid = rawValue === "" || !Number.isFinite(value)
            ? "Informe um valor válido."
            : editor.config.validate(value);
        if (invalid) {
            inventory.showToast(invalid, "!");
            editor.input?.focus();
            return;
        }

        // Sem alteração: só fecha a edição.
        if (value === editor.config.current(record)) {
            cancelInlineEdit(editor);
            return;
        }

        try {
            await inventory.runAction(async () => {
                const data = await requestJson(editor.config.endpoint(record), {
                    method: "POST",
                    body: JSON.stringify(editor.config.payload(value)),
                });

                await reloadAfterAction();
                inventory.showToast(editor.config.successMessage(value, record, data));
            });
        } catch (error) {
            console.error(`Erro ao gravar o campo ${editor.field}:`, error);
            inventory.showToast(error.message || editor.config.errorMessage, "!");
            editor.input?.focus();
        }
    }

    /* =========================================================
       FORNECEDOR — LISTA DE SELEÇÃO COM BUSCA
       Clique no campo para abrir a lista de fornecedores (res.partner);
       digite para filtrar pelo nome e escolha um para gravar no Odoo.
    ========================================================= */

    const supplierPicker = {
        tile: elements.detailCard?.querySelector("[data-supplier-field]"),
        trigger: elements.detailCard?.querySelector("[data-supplier-trigger]"),
        popover: elements.detailCard?.querySelector("[data-supplier-popover]"),
        search: elements.detailCard?.querySelector("[data-supplier-search]"),
        list: elements.detailCard?.querySelector("[data-supplier-list]"),
        message: elements.detailCard?.querySelector("[data-supplier-message]"),
        requestSeq: 0,
        debounceTimer: null,
        open: false,
    };

    function setSupplierMessage(text) {
        if (supplierPicker.message) {
            supplierPicker.message.textContent = text || "";
            supplierPicker.message.classList.toggle("hidden", !text);
        }
    }

    function renderSupplierOptions(suppliers, limit) {
        const record = detail.recordId ? inventory.getRecord(detail.recordId) : null;
        const currentId = record?.supplier_id;

        supplierPicker.list?.replaceChildren(
            ...suppliers.map((supplier) => {
                const selected = supplier.id === currentId;
                const option = createElement("button", `beneficiamento-supplier-option${selected ? " is-selected" : ""}`);
                option.type = "button";
                option.setAttribute("role", "option");
                option.setAttribute("aria-selected", String(selected));
                option.append(createElement("span", "", supplier.name));
                if (selected) {
                    option.insertAdjacentHTML("beforeend", iconSvg("check"));
                }
                option.addEventListener("click", () => selectSupplier(supplier));
                return option;
            }),
        );

        if (!suppliers.length) {
            setSupplierMessage("Nenhum fornecedor encontrado.");
        } else if (limit && suppliers.length >= limit) {
            setSupplierMessage(`Mostrando os ${limit} primeiros. Digite parte do nome para refinar.`);
        } else {
            setSupplierMessage("");
        }
    }

    async function loadSuppliers(term) {
        const seq = ++supplierPicker.requestSeq;
        setSupplierMessage("Carregando fornecedores...");

        try {
            const data = await requestJson(
                `/api/inventario/beneficiamentos/fornecedores?termo=${encodeURIComponent(term || "")}`,
            );
            // Ignora respostas antigas (o usuário continuou digitando).
            if (seq !== supplierPicker.requestSeq || !supplierPicker.open) {
                return;
            }
            renderSupplierOptions(Array.isArray(data?.suppliers) ? data.suppliers : [], data?.limit);
        } catch (error) {
            if (seq === supplierPicker.requestSeq) {
                supplierPicker.list?.replaceChildren();
                setSupplierMessage(error.message || "Não foi possível carregar os fornecedores.");
            }
        }
    }

    function openSupplierPicker() {
        const record = detail.recordId ? inventory.getRecord(detail.recordId) : null;
        if (!canEditInlineFields(record) || inventory.isActionInProgress() || !supplierPicker.popover) {
            return;
        }

        inlineEditors.forEach((editor) => setInlineEditing(editor, false));

        supplierPicker.open = true;
        supplierPicker.popover.classList.remove("hidden");
        supplierPicker.trigger?.setAttribute("aria-expanded", "true");
        if (supplierPicker.search) {
            supplierPicker.search.value = "";
            supplierPicker.search.focus();
        }
        supplierPicker.list?.replaceChildren();
        loadSuppliers("");
    }

    function closeSupplierPicker({ focusTrigger = true } = {}) {
        if (!supplierPicker.open) {
            return;
        }
        supplierPicker.open = false;
        supplierPicker.requestSeq += 1;
        window.clearTimeout(supplierPicker.debounceTimer);
        supplierPicker.popover?.classList.add("hidden");
        supplierPicker.trigger?.setAttribute("aria-expanded", "false");
        if (focusTrigger) {
            supplierPicker.trigger?.focus();
        }
    }

    async function selectSupplier(supplier) {
        const record = detail.recordId ? inventory.getRecord(detail.recordId) : null;
        if (!record || inventory.isActionInProgress()) {
            return;
        }

        if (supplier.id === record.supplier_id) {
            closeSupplierPicker();
            return;
        }

        try {
            await inventory.runAction(async () => {
                await requestJson(`/api/inventario/beneficiamentos/${record.id}/fornecedor`, {
                    method: "POST",
                    body: JSON.stringify({ fornecedor_id: supplier.id }),
                });

                closeSupplierPicker({ focusTrigger: false });
                await reloadAfterAction();
                inventory.showToast(`FORNECEDOR ALTERADO: ${supplier.name}`);
            });
        } catch (error) {
            console.error("Erro ao gravar o fornecedor:", error);
            inventory.showToast(error.message || "Não foi possível gravar o fornecedor.", "!");
        }
    }

    supplierPicker.trigger?.addEventListener("click", () => {
        if (supplierPicker.open) {
            closeSupplierPicker();
        } else {
            openSupplierPicker();
        }
    });

    supplierPicker.search?.addEventListener("input", () => {
        window.clearTimeout(supplierPicker.debounceTimer);
        const term = supplierPicker.search.value;
        supplierPicker.debounceTimer = window.setTimeout(() => loadSuppliers(term), 250);
    });

    supplierPicker.popover?.addEventListener("keydown", (event) => {
        const options = [...(supplierPicker.list?.querySelectorAll(".beneficiamento-supplier-option") || [])];
        const index = options.indexOf(document.activeElement);

        if (event.key === "Escape") {
            event.preventDefault();
            closeSupplierPicker();
        } else if (event.key === "ArrowDown" && options.length) {
            event.preventDefault();
            options[Math.min(index + 1, options.length - 1)].focus();
        } else if (event.key === "ArrowUp" && options.length) {
            event.preventDefault();
            if (index <= 0) {
                supplierPicker.search?.focus();
            } else {
                options[index - 1].focus();
            }
        } else if (event.key === "Enter" && document.activeElement === supplierPicker.search && options.length === 1) {
            // Busca com um único resultado: Enter escolhe direto.
            event.preventDefault();
            options[0].click();
        }
    });

    document.addEventListener("click", (event) => {
        if (supplierPicker.open && supplierPicker.tile && !supplierPicker.tile.contains(event.target)) {
            closeSupplierPicker({ focusTrigger: false });
        }
    });

    elements.detailCard?.querySelectorAll("[data-inline-field]").forEach((tile) => {
        const config = INLINE_FIELDS[tile.dataset.inlineField];
        if (!config) {
            return;
        }

        const editor = {
            field: tile.dataset.inlineField,
            config,
            tile,
            trigger: tile.querySelector("[data-inline-trigger]"),
            form: tile.querySelector("[data-inline-form]"),
            input: tile.querySelector("[data-inline-input]"),
            unit: tile.querySelector("[data-inline-unit]"),
            cancel: tile.querySelector("[data-inline-cancel]"),
        };
        inlineEditors.push(editor);

        editor.trigger?.addEventListener("click", () => openInlineEdit(editor));
        editor.form?.addEventListener("submit", (event) => saveInlineEdit(event, editor));
        editor.cancel?.addEventListener("click", () => cancelInlineEdit(editor));
        editor.input?.addEventListener("keydown", (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                cancelInlineEdit(editor);
            }
        });
    });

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
            await inventory.reapplySearch();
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
       IMPRIMIR ETIQUETA
       O Odoo gera o documento para o IoT e o navegador o envia
       à impressora, como nas demais etapas.
    ========================================================= */

    // A etiqueta só conta como impressa (e libera o GERAR RELATÓRIO) quando o
    // IoT devolve o retorno serializado: resposta HTTP de sucesso com um JSON
    // válido e sem "error" (as rotas do IoT respondem em JSON-RPC).
    async function printLabel(record, button) {
        try {
            await inventory.runAction(async () => {
                const data = await requestJson(
                    `/api/inventario/beneficiamentos/${record.id}/imprimir-etiqueta`,
                    { method: "POST", body: "{}" },
                );

                if (!data?.iot_url || !data?.payload) {
                    throw new Error("Resposta inválida do servidor para impressão.");
                }

                // Falha de rede (IoT desligado, fora da rede ou certificado HTTPS
                // não aceito no navegador): o fetch não recebe resposta nenhuma.
                let iotResponse;
                try {
                    iotResponse = await fetch(data.iot_url, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(data.payload),
                    });
                } catch (networkError) {
                    console.error("Falha ao conectar no IoT:", data.iot_url, networkError);
                    throw new Error(
                        `Não foi possível conectar à impressora (IoT ${new URL(data.iot_url).host}). ` +
                        "Verifique se o IoT está ligado e se o certificado dele foi aceito neste navegador.",
                    );
                }

                const iotResult = await iotResponse.json().catch(() => undefined);

                if (!iotResponse.ok) {
                    throw new Error(`Erro IoT: ${iotResponse.status} - ${JSON.stringify(iotResult ?? iotResponse.statusText)}`);
                }

                if (iotResult === undefined || iotResult === null) {
                    throw new Error("A impressora não retornou a confirmação da impressão. Tente novamente.");
                }

                if (iotResult.error) {
                    const message = iotResult.error.data?.message || iotResult.error.message || JSON.stringify(iotResult.error);
                    throw new Error(`Erro IoT: ${message}`);
                }

                markLabelPrinted(record);
                markPrintButtonPrinted(button);
                renderDetail();

                inventory.showToast(`ETIQUETA DO ${record.reference} ENVIADA PARA IMPRESSÃO`);
            });
        } catch (error) {
            console.error("Erro ao imprimir a etiqueta:", error);
            inventory.showToast(error.message || "Não foi possível imprimir a etiqueta.", "!");
        }
    }

    /* =========================================================
       MODAL DE IMPRESSÃO
       Nesta etapa há duas saídas: a etiqueta do pacote (IoT) e o
       download do PDF do relatório. O usuário escolhe uma ou as duas.
    ========================================================= */

    const printOptions = {
        record: null,
        button: null,
    };

    function updatePrintOptionsSubmit() {
        if (elements.printOptionsSubmit) {
            elements.printOptionsSubmit.disabled =
                !elements.printOptionReport?.checked && !elements.printOptionLabel?.checked;
        }
    }

    function openPrintOptionsModal(record, button) {
        printOptions.record = record;
        printOptions.button = button;

        if (elements.printOptionsInfo) {
            elements.printOptionsInfo.textContent =
                [record.reference, record.batch_name ? `Lote ${record.batch_name}` : null].filter(Boolean).join(" • ");
        }

        // As duas opções vêm sempre marcadas. O PDF só existe depois de gerar
        // o relatório (report_id); sem ele a opção fica desabilitada.
        const hasReport = Boolean(record.report_id);
        if (elements.printOptionReport) {
            elements.printOptionReport.checked = hasReport;
            elements.printOptionReport.disabled = !hasReport;
        }
        if (elements.printOptionReportHint) {
            elements.printOptionReportHint.textContent = hasReport
                ? `Download do relatório ${record.report_name || "de subcontratação"}`
                : "Disponível após gerar o relatório";
        }
        if (elements.printOptionLabel) {
            elements.printOptionLabel.checked = true;
        }
        updatePrintOptionsSubmit();

        window.AppUI.openModal("printOptionsModal");
    }

    // Nome do arquivo enviado pelo servidor (Content-Disposition).
    function getDownloadFilename(response, fallback) {
        const header = response.headers.get("Content-Disposition") || "";
        const match = header.match(/filename="?([^";]+)"?/i);
        return match ? match[1] : fallback;
    }

    // Baixa o PDF do relatório (subcontratado.consolidado) e inicia o
    // download no navegador automaticamente.
    async function downloadReportPdf(record) {
        try {
            await inventory.runAction(async () => {
                const response = await fetch(
                    `/api/inventario/beneficiamentos/${record.id}/relatorio-pdf`,
                    { cache: "no-store" },
                );

                if (!response.ok) {
                    const data = await response.json().catch(() => null);
                    throw new Error(data?.detail || `Erro ao baixar o relatório (HTTP ${response.status}).`);
                }

                const blob = await response.blob();
                const url = URL.createObjectURL(blob);
                const link = createElement("a");
                link.href = url;
                link.download = getDownloadFilename(response, `${record.report_name || "relatorio"}.pdf`);
                document.body.append(link);
                link.click();
                link.remove();
                window.setTimeout(() => URL.revokeObjectURL(url), 1000);

                markReportDownloaded(record);
                renderDetail();

                inventory.showToast(`DOWNLOAD DO RELATÓRIO ${record.report_name || ""} INICIADO`.replace(/\s+/g, " ").trim());
            });
        } catch (error) {
            console.error("Erro ao baixar o PDF do relatório:", error);
            inventory.showToast(error.message || "Não foi possível baixar o PDF do relatório.", "!");
        }
    }

    async function submitPrintOptions(event) {
        event.preventDefault();

        const { record, button } = printOptions;
        const downloadReport = Boolean(elements.printOptionReport?.checked);
        const printEtiqueta = Boolean(elements.printOptionLabel?.checked);

        if (!record || inventory.isActionInProgress() || (!downloadReport && !printEtiqueta)) {
            return;
        }

        window.AppUI.closeModal("printOptionsModal");

        if (printEtiqueta) {
            await printLabel(record, button);
        }

        if (downloadReport) {
            downloadReportPdf(record);
        }
    }

    [elements.printOptionReport, elements.printOptionLabel].forEach((input) => {
        input?.addEventListener("change", updatePrintOptionsSubmit);
    });
    elements.printOptionsForm?.addEventListener("submit", submitPrintOptions);

    // SOLICITAR CORREÇÃO DE PESO: mesmo fluxo da separação, no picking de
    // origem (ticket no helpdesk + marcador 34). O picking fica com a tarja.
    async function requestWeightCorrection(record) {
        if (inventory.isActionInProgress()) {
            return;
        }

        const confirmed = await window.AppUI.confirmAction({
            kicker: "CORREÇÃO DE PESO",
            title: "CORRIGIR PESO DIVERGENTE",
            text: `Deseja solicitar a correção do peso divergente do picking ${record.reference}?`,
            confirmLabel: "CORRIGIR PESO",
        });

        if (!confirmed) {
            return;
        }

        try {
            await inventory.runAction(async () => {
                await requestJson(
                    `/api/inventario/beneficiamentos/${record.id}/corrigir-peso`,
                    { method: "POST", body: "{}" },
                );

                record.correctionRequested = true;
                await reloadAfterAction();
                renderDetail();
                inventory.showToast(`Solicitada Correção de peso do picking ${record.reference} com sucesso!`);
            });
        } catch (error) {
            console.error("Erro ao solicitar correcao de peso:", error);
            inventory.showToast(error.message || "Não foi possível solicitar a correção do peso do produto.", "!");
        }
    }

    /* =========================================================
       RASCUNHO DA FATURA
       Fatura o picking de origem pelo wizard stock.invoice.onshipping
       e mostra o link do beneficiamento no Odoo para continuar.
    ========================================================= */

    function openInvoiceDraftModal(odooUrl) {
        const link = document.getElementById("invoiceDraftLink");
        const openButton = document.getElementById("invoiceDraftOpen");

        if (link) {
            link.href = odooUrl || "#";
            link.textContent = odooUrl || "-";
        }
        if (openButton) {
            openButton.href = odooUrl || "#";
        }

        window.AppUI.openModal("invoiceDraftModal");
    }

    async function createInvoiceDraft(record) {
        if (inventory.isActionInProgress()) {
            return;
        }

        const confirmed = await window.AppUI.confirmAction({
            kicker: "FATURAMENTO",
            title: "CRIAR RASCUNHO DA FATURA",
            text: `Deseja criar o rascunho da fatura do picking ${record.pickingName || record.reference}?`,
            confirmLabel: "CRIAR RASCUNHO",
        });

        if (!confirmed) {
            return;
        }

        try {
            await inventory.runAction(async () => {
                const data = await requestJson(
                    `/api/inventario/beneficiamentos/${record.id}/rascunho-fatura`,
                    { method: "POST", body: "{}" },
                );

                await reloadAfterAction();
                inventory.showToast("RASCUNHO DA FATURA CRIADO COM SUCESSO");
                openInvoiceDraftModal(data.odoo_url || record.odooUrl);
            });
        } catch (error) {
            console.error("Erro ao criar o rascunho da fatura:", error);
            inventory.showToast(error.message || "Não foi possível criar o rascunho da fatura.", "!");
        }
    }

    // CONCLUIR: beneficiamento.action_validate (botão "Validar" do Odoo).
    async function concludeBeneficiamento(record) {
        if (inventory.isActionInProgress()) {
            return;
        }

        const confirmed = await window.AppUI.confirmAction({
            kicker: "FINALIZAÇÃO",
            title: "CONCLUIR BENEFICIAMENTO",
            text: `Deseja concluir o beneficiamento ${record.reference}? O picking de origem será validado e o registro irá para Liberado Para Faturar.`,
            confirmLabel: "CONCLUIR",
        });

        if (!confirmed) {
            return;
        }

        try {
            await inventory.runAction(async () => {
                await requestJson(
                    `/api/inventario/beneficiamentos/${record.id}/concluir`,
                    { method: "POST", body: "{}" },
                );

                await reloadAfterAction();
                inventory.showToast("BENEFICIAMENTO CONCLUÍDO COM SUCESSO");
            });
        } catch (error) {
            console.error("Erro ao concluir o beneficiamento:", error);
            inventory.showToast(error.message || "Não foi possível concluir o beneficiamento.", "!");
        }
    }

    /* =========================================================
       MODAL FORNECEDOR + ITENS
       Misturar Material (batch.wizard) e Gerar Relatório
       (beneficiamento.wizard) usam o mesmo modal.
    ========================================================= */

    const SELECTION_MODES = {
        misturar: {
            kicker: "MISTURAR MATERIAL",
            title: "CRIAR LOTE MISTURADO",
            info: (record) => `Picking ${record.reference}. Escolha o fornecedor e os itens que serão misturados no mesmo lote.`,
            itemsLabel: "Itens a misturar",
            submitLabel: "CONCLUÍDO",
            emptySuppliers: "Nenhum fornecedor com itens na Montagem de Carga.",
            optionsUrl: (record) => `/api/inventario/beneficiamentos/${record.id}/misturar-material`,
            submitUrl: "/api/inventario/beneficiamentos/misturar-material",
            successMessage: (data) => `LOTE ${data.batch_name || ""} CRIADO COM SUCESSO`,
            errorMessage: "Não foi possível misturar o material.",
        },
        relatorio: {
            kicker: "GERAR RELATÓRIO",
            title: "RELATÓRIO DE BENEFICIAMENTO",
            info: (record) => `Picking ${record.reference}. Escolha o fornecedor e os itens que entram no relatório de subcontratação.`,
            itemsLabel: "Itens do relatório",
            submitLabel: "GERAR RELATÓRIO",
            emptySuppliers: "Nenhum fornecedor com itens prontos para o relatório.",
            optionsUrl: (record) => `/api/inventario/beneficiamentos/${record.id}/gerar-relatorio`,
            submitUrl: "/api/inventario/beneficiamentos/gerar-relatorio",
            successMessage: (data) => `RELATÓRIO ${data.report_name || ""} GERADO COM SUCESSO`,
            errorMessage: "Não foi possível gerar o relatório.",
        },
    };

    const selection = {
        mode: null,
        record: null,
        suppliers: [],
        items: [],
        supplierId: null,
        selectedIds: new Set(),
        // Misturar: pickings do mesmo fornecedor e tratamento ainda sem peso
        // (só para o texto do aviso; eles não entram na lista).
        pendingWeight: [],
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

    function updateSelectionSubmit() {
        const count = selection.selectedIds.size;

        if (elements.selectionItemsCounter) {
            elements.selectionItemsCounter.textContent =
                `(${count} ${count === 1 ? "selecionado" : "selecionados"})`;
        }

        if (elements.selectionSubmit) {
            elements.selectionSubmit.disabled = !selection.supplierId || count === 0;
        }
    }

    // Aviso do Misturar Material: só aparece quando o picking aberto é o único
    // item da lista (não há outro do mesmo fornecedor e tratamento com peso).
    function renderWeightWarning(visibleItems) {
        const onlyCurrent = selection.mode === "misturar"
            && visibleItems.length === 1
            && visibleItems[0].current;
        const pending = selection.pendingWeight;

        if (elements.selectionWeightWarningList) {
            elements.selectionWeightWarningList.textContent = pending
                .map((item) => (item.pickingName ? `${item.reference} (${item.pickingName})` : item.reference))
                .join(", ");
        }
        elements.selectionWeightWarningList?.previousElementSibling?.classList.toggle("hidden", pending.length === 0);
        elements.selectionWeightWarningList?.classList.toggle("hidden", pending.length === 0);
        elements.selectionWeightWarning?.classList.toggle("hidden", !onlyCurrent);
    }

    function renderSelectionItems() {
        const items = selection.items.filter((item) => item.supplier_id === selection.supplierId);

        elements.selectionItemList?.replaceChildren(
            ...items.map((item) => {
                const subtitle = [
                    item.pickingName,
                    item.productSend,
                    formatNumber(item.weight, " kg"),
                    item.batch_name ? `Batch ${item.batch_name}` : null,
                ].filter(Boolean).join(" · ");

                const { option, input } = createMixOption({
                    type: "checkbox",
                    name: "selectionItem",
                    value: item.id,
                    checked: selection.selectedIds.has(item.id),
                    title: item.reference,
                    subtitle,
                    badge: item.current ? "ESTE PICKING" : null,
                });

                input.addEventListener("change", () => {
                    if (input.checked) {
                        selection.selectedIds.add(item.id);
                    } else {
                        selection.selectedIds.delete(item.id);
                    }
                    updateSelectionSubmit();
                });

                return option;
            }),
        );

        if (elements.selectionItemsEmpty) {
            elements.selectionItemsEmpty.textContent = selection.supplierId
                ? "Nenhum item disponível para este fornecedor."
                : "Selecione um fornecedor para ver os itens.";
            elements.selectionItemsEmpty.classList.toggle("hidden", items.length > 0);
        }

        renderWeightWarning(items);
        updateSelectionSubmit();
    }

    function selectSelectionSupplier(supplierId) {
        selection.supplierId = supplierId;

        // Ao trocar de fornecedor, só o picking aberto continua pré-selecionado.
        selection.selectedIds = new Set(
            selection.items
                .filter((item) => item.current && item.supplier_id === supplierId)
                .map((item) => item.id),
        );

        renderSelectionItems();
    }

    function renderSelectionSuppliers() {
        elements.selectionSupplierList?.replaceChildren(
            ...selection.suppliers.map((supplier) => {
                const { option, input } = createMixOption({
                    type: "radio",
                    name: "selectionSupplier",
                    value: supplier.id,
                    checked: supplier.id === selection.supplierId,
                    title: supplier.name || "Sem nome",
                    subtitle: `${supplier.itemCount} ${supplier.itemCount === 1 ? "item" : "itens"}`,
                });

                input.addEventListener("change", () => {
                    if (input.checked) {
                        selectSelectionSupplier(supplier.id);
                    }
                });

                return option;
            }),
        );

        elements.selectionSupplierEmpty?.classList.toggle("hidden", selection.suppliers.length > 0);
    }

    async function openSelectionModal(mode, record) {
        const config = SELECTION_MODES[mode];
        if (!config || inventory.isActionInProgress()) {
            return;
        }

        try {
            await inventory.runAction(async () => {
                const data = await requestJson(config.optionsUrl(record));

                selection.mode = mode;
                selection.record = record;
                selection.suppliers = Array.isArray(data.suppliers) ? data.suppliers : [];
                selection.items = Array.isArray(data.items) ? data.items : [];

                const currentSupplier = selection.suppliers.find(
                    (supplier) => supplier.id === data.current_supplier_id,
                );

                if (elements.selectionKicker) {
                    elements.selectionKicker.textContent = config.kicker;
                }
                if (elements.selectionTitle) {
                    elements.selectionTitle.textContent = config.title;
                }
                if (elements.selectionInfo) {
                    elements.selectionInfo.textContent = config.info(record);
                }
                if (elements.selectionItemsLabel) {
                    elements.selectionItemsLabel.textContent = config.itemsLabel;
                }
                if (elements.selectionSupplierEmpty) {
                    elements.selectionSupplierEmpty.textContent = config.emptySuppliers;
                }
                if (elements.selectionSubmit) {
                    elements.selectionSubmit.textContent = config.submitLabel;
                }

                selection.pendingWeight = mode === "misturar" && Array.isArray(data.pending_weight)
                    ? data.pending_weight
                    : [];

                // O picking aberto já vem marcado (e no topo, pela ordem do backend).
                selectSelectionSupplier(currentSupplier ? currentSupplier.id : null);
                renderSelectionSuppliers();

                window.AppUI.openModal("supplierItemsModal");
            });
        } catch (error) {
            console.error("Erro ao carregar os itens do beneficiamento:", error);
            inventory.showToast(error.message || "Não foi possível carregar os itens do beneficiamento.", "!");
        }
    }

    async function submitSelection(event) {
        event.preventDefault();

        const config = SELECTION_MODES[selection.mode];
        if (!config || inventory.isActionInProgress() || !selection.supplierId || selection.selectedIds.size === 0) {
            return;
        }

        try {
            await inventory.runAction(async () => {
                const data = await requestJson(config.submitUrl, {
                    method: "POST",
                    body: JSON.stringify({
                        fornecedor_id: selection.supplierId,
                        beneficiamento_ids: [...selection.selectedIds],
                    }),
                });

                window.AppUI.closeModal("supplierItemsModal");
                await reloadAfterAction();
                inventory.showToast(config.successMessage(data).replace(/\s+/g, " "));
            });
        } catch (error) {
            console.error(`Erro no modal "${config.kicker}":`, error);
            inventory.showToast(error.message || config.errorMessage, "!");
        }
    }

    elements.selectionForm?.addEventListener("submit", submitSelection);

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
