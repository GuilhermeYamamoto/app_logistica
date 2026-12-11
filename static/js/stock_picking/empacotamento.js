(function () {
    "use strict";

    function formatCompactCount(value) {
        return new Intl.NumberFormat("pt-BR", {
            notation: "compact",
            maximumFractionDigits: 2,
        }).format(value);
    }

    function updateReadyToPrintCount(value) {
        const readyToPrintCount = document.getElementById("readyToPrintCount");

        if (!readyToPrintCount) {
            return;
        }

        readyToPrintCount.textContent = formatCompactCount(
            Number.isFinite(value) ? Number(value) : 0,
        );
    }

    window.updateReadyToPrintCount = updateReadyToPrintCount;

    function ensureReadyToPrintCard() {
        const dashboard = document.querySelector(".dashboard");

        if (!dashboard) {
            return;
        }

        const existingCard = dashboard.querySelector(".dashboard-card.ready-to-print");

        if (existingCard) {
            window.AppInventory?.render();
            return;
        }

        const readyCard = document.createElement("button");
        readyCard.type = "button";
        readyCard.className = "dashboard-card ready-to-print";
        readyCard.dataset.filter = "pronto-para-imprimir";
        readyCard.setAttribute(
            "aria-label",
            "PRONTO PARA IMPRIMIR"
        );
        readyCard.innerHTML =
            '<span class="dashboard-label">PRONTO PARA IMPRIMIR</span><strong id="readyToPrintCount">0</strong>';

        dashboard.appendChild(readyCard);

        if (typeof window.AppInventory?.render === "function") {
            window.AppInventory.render();
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener(
            "DOMContentLoaded",
            ensureReadyToPrintCard,
            { once: true }
        );
    } else {
        ensureReadyToPrintCard();
    }

    const inventory = window.AppInventory;

    if (!inventory) {
        console.error(
            "O controlador compartilhado do inventario não foi carregado."
        );
        return;
    }

    let pvGroups = [];
    let inProgressPVIds = new Set();
    let activePVCard = null;
    let activePackageModal = null;
    let selectedPackage = null;
    let activeFinishModal = null;

    function sanitizeToastError(error, fallback) {
        const rawMessage = error?.message || "";
        const cleaned = String(rawMessage)
            .trim()
            .replace(/^Error:\s*/i, "")
            .replace(/\s+/g, " ");

        if (!cleaned) {
            return fallback;
        }

        return cleaned.length > 80 ? fallback : cleaned;
    }

    function enhanceCard(card, record, context) {
        context.replacePrimaryActions([]);
    }

    function scrollToExpandedPV(pvCard) {
        if (!pvCard) {
            return;
        }

        requestAnimationFrame(() => {
            const topbar = document.querySelector(".topbar");

            const topbarHeight =
                topbar?.getBoundingClientRect().height ||
                parseFloat(
                    getComputedStyle(document.documentElement)
                        .getPropertyValue("--topbar-height")
                ) ||
                0;

            const currentTop =
                pvCard.getBoundingClientRect().top +
                window.scrollY;

            const targetTop =
                currentTop -
                topbarHeight -
                12;

            window.scrollTo({
                top: Math.max(0, targetTop),
                behavior: "smooth",
            });
        });
    }

    function normalizeTagIds(record) {
        const rawTagIds = Array.isArray(record?.tagIds)
            ? record.tagIds
            : Array.isArray(record?.tag_ids)
                ? record.tag_ids
                : [];

        return rawTagIds.map((tag) => {
            if (Array.isArray(tag)) {
                return Number(tag[0]);
            }

            if (tag && typeof tag === "object") {
                return Number(tag.id);
            }

            return Number(tag);
        }).filter((tagId) => Number.isFinite(tagId));
    }

    function isReadyToPrintRecord(record) {
        const tagIds = normalizeTagIds(record);

        return Boolean(
            record?.readyToPrint ||
            record?.status === "ready_to_print" ||
            record?.pronto_para_imprimir === true ||
            (
                record?.state === "done" &&
                tagIds.includes(33)
            )
        );
    }

    
    function getPackageRelationId(value) {
        if (Array.isArray(value)) {
            return value.length ? Number(value[0]) : null;
        }

        if (value && typeof value === "object") {
            return value.id == null ? null : Number(value.id);
        }

        if (value == null || value === false || value === "") {
            return null;
        }

        const id = Number(value);
        return Number.isFinite(id) ? id : null;
    }

    function isPackedMoveLine(moveLine) {
        if (!moveLine) {
            return false;
        }

        const sourcePackageId = getPackageRelationId(moveLine.package_id);
        const destinationPackageId = getPackageRelationId(moveLine.result_package_id);

        // O destino pode ficar vazio durante o processamento.
        // Nesse caso, a linha ainda não está empacotada.
        return destinationPackageId !== null &&
            sourcePackageId !== destinationPackageId;
    }

    function isEmpacotamentoStage() {
        return document.body.dataset.stageKey === "empacotamento";
    }

    function isPackedRecord(record) {
        if (
            isEmpacotamentoStage() &&
            Array.isArray(record?.move_lines)
        ) {
            return record.move_lines.some(isPackedMoveLine);
        }

        return normalizeTagIds(record).includes(33);
    }

    function hasMoveLineMarkedForPackage(record) {
        return (record?.move_lines || []).some(
            (moveLine) => Boolean(moveLine?.gerar_pacote),
        );
    }

    function isInProgressRecord(record) {
        return !record?.validated &&
            !isReadyToPrintRecord(record) &&
            inProgressPVIds.has(getPedidoVendaKey(record));
    }

    function updateInProgressPVIds(records) {
        const nextInProgressPVIds = new Set();
        const recordsByPV = new Map();

        for (const record of records || []) {
            const pvKey = getPedidoVendaKey(record);

            if (!recordsByPV.has(pvKey)) {
                recordsByPV.set(pvKey, []);
            }

            recordsByPV.get(pvKey).push(record);
        }

        for (const [pvKey, pvRecords] of recordsByPV) {
            const hasUnfinishedRecord = pvRecords.some(
                (record) =>
                    !record?.validated &&
                    !isReadyToPrintRecord(record),
            );
            const hasMarkedMoveLine = pvRecords.some(
                hasMoveLineMarkedForPackage,
            );

            if (hasUnfinishedRecord && hasMarkedMoveLine) {
                nextInProgressPVIds.add(pvKey);
            }
        }

        inProgressPVIds = nextInProgressPVIds;
    }

    function buildPVGroupsData(records) {
        const groupsById = new Map();

        for (const record of records || []) {
            const pvId = record?.pedido_venda_id ?? null;
            const key =
                pvId === null
                    ? "__NO_PV__"
                    : String(pvId);

            if (!groupsById.has(key)) {
                groupsById.set(key, {
                    pedido_venda_id: pvId,
                    pedido_venda_name:
                        record?.pedido_venda_name || null,
                    pickings: [],
                });
            }

            groupsById.get(key).pickings.push(record);
        }

        return Array.from(groupsById.values());
    }

    function buildPVGroups(records) {
        pvGroups = buildPVGroupsData(
            (records || []).filter((record) => !isReadyToPrintRecord(record)),
        );
    }

    function onRecordsReplaced(records) {
        updateInProgressPVIds(records);
        buildPVGroups(records);

        setTimeout(() => {
            try {
                const isReadyToPrintView =
                    document.querySelector(
                        ".dashboard-card.ready-to-print.active",
                    ) !== null;
                const groupsToRender = isReadyToPrintView
                    ? buildPVGroupsData(
                        records.filter(isReadyToPrintRecord),
                    )
                    : pvGroups;

                renderPVGroupsDOM(
                    groupsToRender,
                    isReadyToPrintView,
                );
            } catch (error) {
                console.error(
                    "Erro ao renderizar grupos de PV no empacotamento:",
                    error
                );
            }
        }, 0);
    }

    async function getAvailablePackages() {
        const response = await fetch("/api/inventario/embalagens");

        if (!response.ok) {
            throw new Error("Não foi possível carregar as embalagens disponíveis.");
        }

        return await response.json();
    }

    async function gerarPacote(data) {
        const response = await fetch(
            "/api/inventario/gerar-pacote",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(data),
            }
        );

        if (!response.ok) {
            let detail =
                "Não foi possível gerar o pacote.";

            try {
                const errorData =
                    await response.json();

                detail =
                    errorData.detail || detail;
            } catch (error) {
                // Mantém a mensagem padrão.
            }

            throw new Error(detail);
        }

        return await response.json();
    }

    async function finalizarPickings(data) {
        const response = await fetch(
            "/api/inventario/finalizar",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(data),
            }
        );

        if (!response.ok) {
            let detail =
                "Não foi possível finalizar.";

            try {
                const errorData =
                    await response.json();

                detail =
                    errorData.detail || detail;
            } catch (error) {
                // Mantém a mensagem padrão.
            }

            throw new Error(detail);
        }

        return await response.json();
    }

    async function refreshRecords({ replaceRecords }) {
        const stageKey =
            document.body.dataset.stageKey;

        const response = await fetch(
            `/api/inventario/pickings/refresh/${encodeURIComponent(stageKey)}`,
            {
                headers: {
                    Accept: "application/json",
                },
                cache: "no-store",
            }
        );

        const data =
            await response.json().catch(
                () => null
            );

        if (
            !response.ok ||
            !Array.isArray(data?.records)
        ) {
            throw new Error(
                data?.detail ||
                "Não foi possível atualizar os registros."
            );
        }

        replaceRecords(data.records);
    }

    async function printPackageLabel(picking) {
        try {
            await inventory.runAction(async () => {
                const response = await fetch(
                    "/api/inventario/imprimir-pacote",
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                            package_id: picking.packageId,
                        }),
                    },
                );
                const data = await response.json().catch(() => ({}));

                if (!response.ok) {
                    throw new Error(
                        data.detail ||
                        "Não foi possível imprimir o pacote.",
                    );
                }

                inventory.showToast(
                    `PACOTE DO ${picking.pv} ENVIADO PARA IMPRESSÃO`,
                );

                await refreshRecords({
                    replaceRecords: inventory.replaceRecords,
                });
                await inventory.reapplySearch();
                window.AppInventory.render();
            });

        } catch (error) {
            console.error("Erro ao imprimir pacote:", error);
            inventory.showToast(
                error.message || "Não foi possível imprimir o pacote.",
                "!",
            );
        }
    }

    function getPickingPackageIds(picking) {
        const packageIds = [picking?.packageId];

        return packageIds
            .map((packageId) => Number(packageId))
            .filter((packageId) => Number.isInteger(packageId) && packageId > 0);
    }

    async function printGroupPackages(group) {
        const uniquePackageIds = new Set(
            (group.pickings || []).flatMap(getPickingPackageIds),
        );

        for (const packageId of uniquePackageIds) {
            await printPackageLabel({
                packageId,
                pv: group.pedido_venda_name || "PV",
            });
        }
    }

    function hasPackageId(picking) {
        return getPickingPackageIds(picking).length > 0;
    }

    function getPedidoVendaKey(record) {
        return record?.pedido_venda_id ?? "__NO_PV__";
    }

    function getPedidoVendaCount(records, matches = () => true) {
        return new Set(
            (records || [])
                .filter(matches)
                .map(getPedidoVendaKey),
        ).size;
    }

    function getReadyToPrintPedidoVendaCount(records) {
        return getPedidoVendaCount(records, isReadyToPrintRecord);
    }

    function isFirstPickingForPackage(picking, packageIdsAlreadyRendered) {
        const packageIds = getPickingPackageIds(picking);
        const packageId = packageIds[0];

        if (!packageId || packageIdsAlreadyRendered.has(packageId)) {
            return false;
        }

        packageIdsAlreadyRendered.add(packageId);
        return true;
    }

    function getSelectedPickings(group, pickingsList) {
        const selectedMoveLineIds = new Set(
            Array.from(
                pickingsList.querySelectorAll(
                    ".emp-picking-checkbox:checked",
                ),
            ).flatMap((checkbox) => {
                const item = checkbox.closest(".emp-picking-item");

                try {
                    return JSON.parse(item?.dataset.moveLineIds || "[]");
                } catch (error) {
                    return [];
                }
            }).map(Number),
        );

        return group.pickings
            .map((picking) => {
                const moveLines = (picking.move_lines || []).filter(
                    (moveLine) => selectedMoveLineIds.has(Number(moveLine.id)),
                );

                return moveLines.length
                    ? { ...picking, move_lines: moveLines }
                    : null;
            })
            .filter(Boolean);
    }

    function updateMoveLinesPackageState(moveLineIds, marked) {
        const selectedMoveLineIds = new Set(
            moveLineIds.map((moveLineId) => Number(moveLineId)),
        );

        for (const record of inventory.getRecords()) {
            for (const moveLine of record.move_lines || []) {
                if (selectedMoveLineIds.has(Number(moveLine.id))) {
                    moveLine.gerar_pacote = marked;
                }
            }
        }
    }

    async function marcarMoveLinesParaPacote(
        moveLineIds
    ) {
        if (!moveLineIds?.length) {
            return;
        }

        const response = await fetch(
            "/api/inventario/marcar-para-pacote",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    move_line_ids: moveLineIds,
                }),
            }
        );

        if (!response.ok) {
            let detail =
                "Não foi possível marcar as linhas para pacote.";

            try {
                const errorData =
                    await response.json();

                detail =
                    errorData.detail || detail;
            } catch (error) {
                // Mantém a mensagem padrão.
            }

            throw new Error(detail);
        }

        return await response.json();
    }

    async function tirarMoveLinesDoPacote(
        moveLineIds
    ) {
        if (!moveLineIds?.length) {
            return;
        }

        const response = await fetch(
            "/api/inventario/tirar-do-pacote",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    move_line_ids: moveLineIds,
                }),
            }
        );

        if (!response.ok) {
            let detail =
                "Não foi possível remover as linhas do pacote.";

            try {
                const errorData =
                    await response.json();

                detail =
                    errorData.detail || detail;
            } catch (error) {
                // Mantém a mensagem padrão.
            }

            throw new Error(detail);
        }

        return await response.json();
    }

    async function selecionarTodos(data) {
        const response = await fetch(
            "/api/inventario/selecionar-todos",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(data),
            }
        );

        if (!response.ok) {
            let detail =
                "Não foi possível selecionar todos os pickings.";

            try {
                const errorData =
                    await response.json();

                detail =
                    errorData.detail || detail;
            } catch (error) {
                // Mantém a mensagem padrão.
            }

            throw new Error(detail);
        }

        return await response.json();
    }

    function setupCheckboxChange(pickingsList) {
        pickingsList.addEventListener(
            "change",
            async (event) => {
                const checkbox =
                    event.target.closest(
                        ".emp-picking-checkbox"
                    );

                if (!checkbox) {
                    return;
                }

                const pickingItem =
                    checkbox.closest(
                        ".emp-picking-item"
                    );

                if (!pickingItem) {
                    return;
                }

                let moveLineIds = [];

                try {
                    moveLineIds = JSON.parse(
                        pickingItem.dataset.moveLineIds || "[]"
                    );
                } catch (error) {
                    console.error(
                        "Não foi possível ler as move lines do picking:",
                        error
                    );

                    checkbox.checked =
                        !checkbox.checked;

                    inventory.showToast(
                        "Não foi possível identificar as linhas do picking.",
                        "!"
                    );

                    return;
                }

                moveLineIds = moveLineIds
                    .map((id) => Number(id))
                    .filter(
                        (id) =>
                            Number.isInteger(id) &&
                            id > 0
                    );

                if (!moveLineIds.length) {
                    checkbox.checked =
                        !checkbox.checked;

                    inventory.showToast(
                        "O picking selecionado não possui move lines.",
                        "!"
                    );

                    return;
                }

                try {
                    if (checkbox.checked) {
                        await marcarMoveLinesParaPacote(
                            moveLineIds
                        );

                        inventory.showToast(
                            "Linha adicionada ao pacote!"
                        );

                        updateMoveLinesPackageState(moveLineIds, true);
                        updateInProgressPVIds(inventory.getRecords());

                        console.log(
                            "Move lines marcadas para pacote:",
                            moveLineIds
                        );
                    } else {
                        await tirarMoveLinesDoPacote(
                            moveLineIds
                        );

                        inventory.showToast(
                            "Linha removida do pacote!"
                        );

                        updateMoveLinesPackageState(moveLineIds, false);
                        updateInProgressPVIds(inventory.getRecords());

                        console.log(
                            "Move lines removidas do pacote:",
                            moveLineIds
                        );
                    }
                } catch (error) {
                    console.error(
                        "Erro ao atualizar pacote das move lines:",
                        error
                    );

                    // Volta a checkbox para o estado anterior
                    // se o backend retornar erro.
                    checkbox.checked =
                        !checkbox.checked;

                    inventory.showToast(
                        sanitizeToastError(
                            error,
                            "Não foi possível atualizar o pacote."
                        ),
                        "!"
                    );
                }
            }
        );
    }

    function closePackageModal() {
        if (!activePackageModal) {
            return;
        }

        activePackageModal.remove();

        activePackageModal = null;
        selectedPackage = null;

        document.body.classList.remove(
            "emp-modal-open"
        );
    }

    function markPickingsAsPacked(
        pickingsList,
        selectedPickings
    ) {
        const selectedMoveLineIds =
            new Set(
                selectedPickings
                    .flatMap((picking) => picking.move_lines || [])
                    .map((moveLine) => String(moveLine.id)),
            );

        const pickingItems =
            pickingsList.querySelectorAll(
                ".emp-picking-item"
            );

        pickingItems.forEach(
            (pickingItem) => {
                let moveLineIds = [];

                try {
                    moveLineIds = JSON.parse(
                        pickingItem.dataset.moveLineIds || "[]",
                    ).map(String);
                } catch (error) {
                    console.error(
                        "Não foi possível ler as move lines do item:",
                        error,
                    );
                    return;
                }

                if (!moveLineIds.some((id) => selectedMoveLineIds.has(id))) {
                    return;
                }

                pickingItem.classList.add(
                    "emp-picking-packed"
                );

                const checkbox =
                    pickingItem.querySelector(
                        ".emp-picking-checkbox"
                    );

                if (checkbox) {
                    checkbox.checked = false;
                    checkbox.disabled = true;
                }
            }
        );
    }

    function closeFinishModal() {
        if (!activeFinishModal) {
            return;
        }

        activeFinishModal.remove();

        activeFinishModal = null;

        document.body.classList.remove(
            "emp-modal-open"
        );
    }


    function openFinishModal(selectedPickings) {
        closeFinishModal();

        // =========================================
        // OVERLAY
        // =========================================

        const modalOverlay =
            document.createElement("div");

        modalOverlay.className =
            "modal-overlay";


        // =========================================
        // MODAL
        // =========================================

        const modal =
            document.createElement("div");

        modal.className =
            "modal action-modal";


        // =========================================
        // CABEÇALHO
        // =========================================

        const modalHeader =
            document.createElement("div");

        modalHeader.className =
            "modal-header";


        const headerContent =
            document.createElement("div");


        const kicker =
            document.createElement("span");

        kicker.className =
            "modal-kicker";

        kicker.textContent =
            "FINALIZAÇÃO";


        const title =
            document.createElement("h2");

        title.textContent =
            "Finalizar";


        headerContent.append(
            kicker,
            title
        );


        const closeButton =
            document.createElement("button");

        closeButton.type = "button";

        closeButton.className =
            "close-modal";

        closeButton.setAttribute(
            "aria-label",
            "Fechar"
        );

        closeButton.textContent =
            "×";

        closeButton.addEventListener(
            "click",
            closeFinishModal
        );


        modalHeader.append(
            headerContent,
            closeButton
        );


        // =========================================
        // ÍCONE
        // =========================================

        const actionIcon =
            document.createElement("div");

        actionIcon.className =
            "action-icon validation-icon";

        actionIcon.innerHTML = AppIcons.svg("check");


        // =========================================
        // MENSAGEM
        // =========================================

        const message =
            document.createElement("p");

        message.textContent =
            "Você tem certeza que deseja finalizar?";


        // =========================================
        // BOTÕES
        // =========================================

        const modalFooter =
            document.createElement("div");

        modalFooter.className =
            "modal-footer";


        const cancelButton =
            document.createElement("button");

        cancelButton.type = "button";

        cancelButton.className =
            "secondary-button";

        cancelButton.textContent =
            "CANCELAR";

        cancelButton.addEventListener(
            "click",
            closeFinishModal
        );


        const confirmButton =
            document.createElement("button");

        confirmButton.type = "button";

        confirmButton.className =
            "primary-button";

        confirmButton.textContent =
            "CONFIRMAR";


        // Por enquanto, sem funcionalidade.
        confirmButton.addEventListener(
            "click",
            async (event) => {
                event.stopPropagation();

                const pickingIds =
                    selectedPickings
                        .map(
                            (picking) =>
                                Number(picking.id)
                        )
                        .filter(
                            (id) =>
                                Number.isInteger(id) &&
                                id > 0
                        );

                const moveLineIds =
                    selectedPickings
                        .flatMap(
                            (picking) =>
                                picking.move_lines || []
                        )
                        .map(
                            (moveLine) =>
                                Number(moveLine.id)
                        )
                        .filter(
                            (id) =>
                                Number.isInteger(id) &&
                                id > 0
                        );

                if (!pickingIds.length) {
                    inventory.showToast(
                        "Nenhum picking foi selecionado.",
                        "!"
                    );

                    return;
                }

                if (!moveLineIds.length) {
                    inventory.showToast(
                        "Nenhuma move line foi encontrada nos pickings selecionados.",
                        "!"
                    );

                    return;
                }

                const finishPayload = {
                    picking_ids:
                        pickingIds,

                    move_line_ids:
                        moveLineIds,
                };

                console.log(
                    "Payload enviado para finalizar:",
                    finishPayload
                );

                confirmButton.disabled =
                    true;

                confirmButton.textContent =
                    "FINALIZANDO...";

                try {
                    const result =
                        await inventory.runAction(
                            () => finalizarPickings(
                                finishPayload,
                            ),
                        );

                    console.log(
                        "Finalização concluída:",
                        result
                    );

                    const finalizedPickingIds =
                        new Set(
                            pickingIds.map(
                                (id) => Number(id)
                            )
                        );

                    const currentRecords =
                        inventory.getRecords
                            ? inventory.getRecords()
                            : [];

                    const remainingRecords =
                        currentRecords.filter(
                            (record) =>
                                !finalizedPickingIds.has(
                                    Number(record.id)
                                )
                        );

                    closeFinishModal();

                    inventory.replaceRecords(
                        remainingRecords
                    );

                    inventory.showToast(
                        "Finalização concluída com sucesso!"
                    );
                    window.location.reload();

                } catch (error) {
                    console.error(
                        "Erro ao finalizar:",
                        error
                    );

                    inventory.showToast(
                        sanitizeToastError(
                            error,
                            "Não foi possível finalizar."
                        ),
                        "!"
                    );

                    confirmButton.disabled =
                        false;

                    confirmButton.textContent =
                        "CONFIRMAR";
                }
            }
        );


        modalFooter.append(
            cancelButton,
            confirmButton
        );


        // =========================================
        // MONTAGEM
        // =========================================

        modal.append(
            modalHeader,
            actionIcon,
            message,
            modalFooter
        );


        modalOverlay.appendChild(
            modal
        );


        // =========================================
        // FECHAR CLICANDO FORA
        // =========================================

        modalOverlay.addEventListener(
            "click",
            (event) => {
                if (
                    event.target ===
                    modalOverlay
                ) {
                    closeFinishModal();
                }
            }
        );


        // =========================================
        // ABRIR
        // =========================================

        document.body.appendChild(
            modalOverlay
        );

        activeFinishModal =
            modalOverlay;

        document.body.classList.add(
            "emp-modal-open"
        );
    }

    async function openPackageModal(pvGroup, selectedPickings) {
        closePackageModal();

        selectedPackage = null;

        const modalOverlay =
            document.createElement("div");

        modalOverlay.className =
            "emp-package-modal-overlay";

        const modal =
            document.createElement("div");

        modal.className =
            "emp-package-modal";

        // =========================================
        // CABEÇALHO
        // =========================================

        const modalHeader =
            document.createElement("div");

        modalHeader.className =
            "emp-package-modal-header";

        const modalTitle =
            document.createElement("strong");

        modalTitle.className =
            "emp-package-modal-title";

        modalTitle.textContent =
            "Gerar pacote";

        const closeButton =
            document.createElement("button");

        closeButton.type = "button";

        closeButton.className =
            "emp-package-modal-close";

        closeButton.setAttribute(
            "aria-label",
            "Fechar"
        );

        closeButton.innerHTML = "×";

        closeButton.addEventListener(
            "click",
            closePackageModal
        );

        modalHeader.append(
            modalTitle,
            closeButton
        );

        // =========================================
        // CONTEÚDO
        // =========================================

        const modalContent =
            document.createElement("div");

        modalContent.className =
            "emp-package-modal-content";

        const instruction =
            document.createElement("p");

        instruction.className =
            "emp-package-modal-instruction";

        instruction.textContent =
            "Selecione a embalagem.";

        // =========================================
        // SELECT DE EMBALAGEM
        // =========================================

        const packageSelector =
            document.createElement("div");

        packageSelector.className =
            "emp-package-selector";

        packageSelector.setAttribute(
            "role",
            "button"
        );

        packageSelector.setAttribute(
            "tabindex",
            "0"
        );

        const packageSelectorText =
            document.createElement("span");

        packageSelectorText.className =
            "emp-package-selector-text";

        packageSelectorText.textContent =
            "Selecione a embalagem";

        const packageSelectorIcon =
            document.createElement("span");

        packageSelectorIcon.className =
            "emp-package-selector-icon";

        packageSelectorIcon.textContent =
            "▾";

        packageSelector.append(
            packageSelectorText,
            packageSelectorIcon
        );

        const packageOptions =
            document.createElement("div");

        packageOptions.className =
            "emp-package-options hidden";

        async function togglePackageOptions() {
            if (
                !packageOptions.classList.contains(
                    "hidden"
                )
            ) {
                packageOptions.classList.add(
                    "hidden"
                );

                return;
            }

            packageOptions.replaceChildren();

            packageSelectorText.textContent =
                "Carregando embalagens...";

            try {
                const availablePackages =
                    await inventory.runAction(
                        () => getAvailablePackages(),
                    );

                for (const packageData of availablePackages) {
                    const option =
                        document.createElement("button");

                    option.type = "button";

                    option.className =
                        "emp-package-option";

                    option.dataset.packageId =
                        String(packageData.id);

                    option.textContent =
                        packageData.name;

                    option.addEventListener(
                        "click",
                        (event) => {
                            event.stopPropagation();

                            selectedPackage =
                                packageData;

                            packageSelectorText.textContent =
                                packageData.name;

                            packageSelector.classList.add(
                                "has-selection"
                            );

                            packageOptions.classList.add(
                                "hidden"
                            );

                            finishPackageButton.disabled =
                                false;

                            inventory.showToast(
                                "Embalagem selecionada!"
                            );
                        }
                    );

                    packageOptions.appendChild(
                        option
                    );
                }

                packageSelectorText.textContent =
                    selectedPackage?.name ||
                    "Selecione a embalagem";

                packageOptions.classList.remove(
                    "hidden"
                );
            } catch (error) {
                console.error(
                    "Erro ao carregar embalagens:",
                    error
                );

                packageSelectorText.textContent =
                    "Erro ao carregar embalagens";
            }
        }

        packageSelector.addEventListener(
            "click",
            togglePackageOptions
        );

        packageSelector.addEventListener(
            "keydown",
            (event) => {
                if (
                    event.key === "Enter" ||
                    event.key === " "
                ) {
                    event.preventDefault();

                    togglePackageOptions();
                }
            }
        );

        // =========================================
        // AÇÕES
        // =========================================

        const modalActions =
            document.createElement("div");

        modalActions.className =
            "emp-package-modal-actions";

        const cancelButton =
            document.createElement("button");

        cancelButton.type = "button";

        cancelButton.className =
            "emp-package-modal-cancel";

        cancelButton.textContent =
            "CANCELAR";

        cancelButton.addEventListener(
            "click",
            closePackageModal
        );

        const finishPackageButton =
            document.createElement("button");

        finishPackageButton.type = "button";

        finishPackageButton.className =
            "emp-package-modal-finish";

        finishPackageButton.textContent =
            "FINALIZAR";

        finishPackageButton.disabled =
            true;

        finishPackageButton.addEventListener(
            "click",
            async (event) => {
                event.stopPropagation();

                if (!selectedPackage) {
                    return;
                }

                const pickingIds =
                    selectedPickings
                        .map(
                            (picking) =>
                                Number(picking.id)
                        )
                        .filter(
                            (id) =>
                                Number.isInteger(id) &&
                                id > 0
                        );

                const moveLineIds =
                    selectedPickings
                        .flatMap(
                            (picking) =>
                                picking.move_lines || []
                        )
                        .map(
                            (moveLine) =>
                                Number(moveLine.id)
                        )
                        .filter(
                            (id) =>
                                Number.isInteger(id) &&
                                id > 0
                        );

                if (!pickingIds.length) {
                    inventory.showToast(
                        "Nenhum picking foi selecionado.",
                        "!"
                    );

                    return;
                }

                if (!moveLineIds.length) {
                    inventory.showToast(
                        "Nenhuma move line foi encontrada nos pickings selecionados.",
                        "!"
                    );

                    return;
                }

                const packagePayload = {
                    picking_ids:
                        pickingIds,

                    move_line_ids:
                        moveLineIds,

                    package_type_id:
                        Number(selectedPackage.id),
                };

                console.log(
                    "Payload enviado para gerar pacote:",
                    packagePayload
                );

                finishPackageButton.disabled =
                    true;

                finishPackageButton.textContent =
                    "GERANDO...";

                try {
                    const result =
                        await inventory.runAction(
                            () => gerarPacote(
                                packagePayload,
                            ),
                        );

                    console.log(
                        "Pacote gerado com sucesso:",
                        result
                    );

                    closePackageModal();

                    inventory.showToast(
                        "Pacote gerado com sucesso!"
                    );

                    await refreshRecords({
                        replaceRecords: inventory.replaceRecords,
                    });
                    await inventory.reapplySearch();
                    inventory.render();

                } catch (error) {
                    console.error(
                        "Erro ao gerar pacote:",
                        error
                    );

                    inventory.showToast(
                        sanitizeToastError(
                            error,
                            "Não foi possível gerar pacote."
                        ),
                        "!"
                    );

                    finishPackageButton.disabled =
                        false;

                    finishPackageButton.textContent =
                        "FINALIZAR";
                }
            }
        );

        modalActions.append(
            cancelButton,
            finishPackageButton
        );

        // =========================================
        // MONTAGEM
        // =========================================

        modalContent.append(
            instruction,
            packageSelector,
            packageOptions
        );

        modal.append(
            modalHeader,
            modalContent,
            modalActions
        );

        modalOverlay.appendChild(modal);

        // Fecha clicando fora do modal.
        modalOverlay.addEventListener(
            "click",
            (event) => {
                if (event.target === modalOverlay) {
                    closePackageModal();
                }
            }
        );

        document.body.appendChild(
            modalOverlay
        );

        activePackageModal =
            modalOverlay;

        document.body.classList.add(
            "emp-modal-open"
        );
    }

    function renderPVGroupsDOM(
        groupsToRender = pvGroups,
        readyToPrintView = false,
    ) {
        const container =
            document.getElementById("pickingsContainer");

        if (!container) {
            return;
        }

        const activePVKey =
            activePVCard?.dataset?.pvId || null;

        activePVCard = null;
        container.replaceChildren();

        for (const group of groupsToRender || []) {
            const pvCard = document.createElement("section");
            pvCard.className = "pv-card";
            const isReadyToPrintView = readyToPrintView;

            const pvKey =
                group.pedido_venda_id === null
                    ? "__NO_PV__"
                    : String(group.pedido_venda_id);

            pvCard.dataset.pvId = pvKey;

            const shouldRestoreOpen =
                activePVKey !== null &&
                activePVKey === pvKey;

            // =========================
            // HEADER DO PV
            // =========================

            const header =
                document.createElement("div");

            header.className = "pv-header";

            const left =
                document.createElement("div");

            left.className = "pv-header-left";

            const pvTitle =
                document.createElement("strong");

            pvTitle.className = "pv-title";

            pvTitle.textContent =
                group.pedido_venda_name ||
                (
                    group.pedido_venda_id
                        ? `PV ${group.pedido_venda_id}`
                        : "SEM PV"
                );

            left.appendChild(pvTitle);

            // =========================
            // AÇÕES DO PV
            // =========================

            const pvActions = document.createElement("div");
            pvActions.className = "pv-actions";

            const hasGeneratedPackage = group.pickings.some(
                (picking) => hasPackageId(picking) || isPackedRecord(picking),
            );

            let expandedCompletedButton = null;
            let expandedGeneratePackageButton = null;

            function restoreDefaultPVActions() {
                if (expandedCompletedButton) {
                    expandedCompletedButton.remove();
                    expandedCompletedButton = null;
                }

                if (expandedGeneratePackageButton) {
                    expandedGeneratePackageButton.remove();
                    expandedGeneratePackageButton = null;
                }

                if (isReadyToPrintView) {
                    pvActions.replaceChildren(printPackagesButton);
                    return;
                }

                pvActions.replaceChildren(
                    packageButton,
                    finishButton
                );
            }

            // =========================
            // PV AINDA NÃO EMPACOTADO
            // =========================

            // BOTÃO EMPACOTAR

            const packageButton = document.createElement("button");

            packageButton.type = "button";
            packageButton.className =
                "pv-action-button pv-package-button";

            packageButton.setAttribute(
                "aria-label",
                "Empacotar PV"
            );

            packageButton.innerHTML = `
                <span class="pv-action-icon">${AppIcons.svg("package")}</span>
                <span>EMPACOTAR</span>
            `;

            packageButton.addEventListener("click", (event) => {
                event.stopPropagation();

                if (activePVCard && activePVCard !== pvCard) {
                    return;
                }

                expandPV();
            });

            // BOTÃO FINALIZAR

            const finishButton = document.createElement("button");

            finishButton.type = "button";
            finishButton.className =
                "pv-action-button pv-finish-button";
            finishButton.disabled = false;

            finishButton.setAttribute(
                "aria-label",
                "Finalizar PV"
            );

            finishButton.innerHTML = `
                <span class="pv-action-icon">${AppIcons.svg("check")}</span>
                <span>FINALIZAR</span>
            `;

            finishButton.addEventListener(
                "click",
                (event) => {
                    event.stopPropagation();

                    openFinishModal(
                        group.pickings
                    );
                }
            );
            
            function showExpandedPVActions() {
                // A visualização "Pronto para imprimir" mantém
                // suas ações próprias.
                if (isReadyToPrintView) {
                    return;
                }

                // Cria o botão CONCLUÍDO apenas uma vez.
                if (!expandedCompletedButton) {
                    expandedCompletedButton = document.createElement("button");

                    expandedCompletedButton.type = "button";
                    expandedCompletedButton.className = "pv-completed-button";
                    expandedCompletedButton.disabled = !hasGeneratedPackage;

                    expandedCompletedButton.innerHTML = `
                        <span class="pv-completed-icon">${AppIcons.svg("check")}</span>
                        <span>CONCLUÍDO</span>
                    `;

                    expandedCompletedButton.setAttribute(
                        "aria-label",
                        "Concluir PV"
                    );

                    expandedCompletedButton.addEventListener("click", (event) => {
                        event.stopPropagation();
                        openFinishModal(group.pickings);
                    });
                }

                // Cria o botão GERAR PACOTE apenas uma vez.
                if (!expandedGeneratePackageButton) {
                    expandedGeneratePackageButton = document.createElement("button");

                    expandedGeneratePackageButton.type = "button";
                    expandedGeneratePackageButton.className =
                        "pv-action-button pv-generate-package-button";

                    expandedGeneratePackageButton.setAttribute(
                        "aria-label",
                        "Gerar pacote"
                    );

                    expandedGeneratePackageButton.innerHTML = `
                        <span class="pv-action-icon">${AppIcons.svg("package")}</span>
                        <span>GERAR PACOTE</span>
                    `;

                    expandedGeneratePackageButton.addEventListener("click", (event) => {
                        event.stopPropagation();

                        const selectedPickings = getSelectedPickings(
                            group,
                            pickingsList
                        );

                        openPackageModal(group, selectedPickings);
                    });
                }

                // Garante que CONCLUÍDO esteja abaixo da lista do PV.
                if (expandedCompletedButton.parentElement !== pvCard) {
                    pvCard.appendChild(expandedCompletedButton);
                }

                // Substitui EMPACOTAR e FINALIZAR por GERAR PACOTE.
                pvActions.replaceChildren(expandedGeneratePackageButton);
            }


            const printPackagesButton = document.createElement("button");
            printPackagesButton.type = "button";
            printPackagesButton.className =
                "pv-action-button pv-print-packages-button";
            printPackagesButton.setAttribute(
                "aria-label",
                "Imprimir pacotes",
            );
            printPackagesButton.innerHTML = `
                <span class="pv-action-icon">${AppIcons.svg("print")}</span>
                <span>IMPRIMIR PACOTES</span>
            `;
            printPackagesButton.disabled =
                !group.pickings.some(hasPackageId);
            printPackagesButton.addEventListener(
                "click",
                (event) => {
                    event.stopPropagation();
                    printGroupPackages(group);
                },
            );

            if (isReadyToPrintView) {
                pvActions.append(printPackagesButton);
            } else {
                pvActions.append(
                    packageButton,
                    finishButton,
                );
            }

            header.append(
                left,
                pvActions,
            );

            pvCard.appendChild(header);

            // =========================
            // LISTA DE PICKINGS
            // =========================

            const pickingsList =
                document.createElement("div");
            const packageIdsAlreadyRendered = new Set();

            pickingsList.className =
                shouldRestoreOpen
                    ? "pv-pickings"
                    : "pv-pickings hidden";

            const pickingEntries = isReadyToPrintView
                ? group.pickings.map((picking) => ({
                    picking,
                    moveLine: null,
                }))
                : group.pickings.flatMap((picking) =>
                    (picking.move_lines || []).map((moveLine) => ({
                        picking,
                        moveLine,
                    })),
                );

            for (
                const [index, entry]
                of pickingEntries.entries()
            ) {
                const { picking, moveLine } = entry;
                const pickingItem =
                    document.createElement("div");

                const isPacked = !isReadyToPrintView && (
                    isEmpacotamentoStage()
                        ? isPackedMoveLine(moveLine)
                        : isPackedRecord(picking)
                );

                pickingItem.className = [
                    "emp-picking-item",
                    isPacked ? "emp-picking-packed" : "",
                ].filter(Boolean).join(" ");

                pickingItem.dataset.pickingId =
                    String(picking.id);

                pickingItem.dataset.moveLineIds =
                    JSON.stringify(
                        moveLine
                            ? [moveLine.id].filter(Boolean)
                            : (picking.move_lines || [])
                                .map((line) => line.id)
                                .filter(Boolean)
                    );

                const checkbox =
                    document.createElement("input");

                checkbox.type = "checkbox";
                checkbox.className =
                    "emp-picking-checkbox";

                checkbox.checked =
                    !isPacked &&
                    Boolean(moveLine?.gerar_pacote === true);
                checkbox.disabled = isPacked;

                checkbox.setAttribute(
                    "aria-label",
                    `Selecionar linha ${index + 1}`
                );

                const info =
                    document.createElement("div");

                info.className =
                    "emp-picking-info";

                // PRIMEIRA LINHA

                const firstRow =
                    document.createElement("div");

                firstRow.className =
                    "emp-picking-row";

                const product =
                    document.createElement("div");

                product.className =
                    "emp-picking-field";

                const productLabel =
                    document.createElement("span");

                productLabel.className =
                    "emp-picking-label";

                productLabel.textContent =
                    "Produto";

                const productValue =
                    document.createElement("strong");

                productValue.className =
                    "emp-picking-value";

                productValue.textContent =
                    moveLine?.referencia_interna ||
                    "Sem produto";

                product.append(
                    productLabel,
                    productValue
                );

                const weight =
                    document.createElement("div");

                weight.className =
                    "emp-picking-field";

                const weightLabel =
                    document.createElement("span");

                weightLabel.className =
                    "emp-picking-label";

                weightLabel.textContent =
                    "Peso";

                const weightValue =
                    document.createElement("strong");

                weightValue.className =
                    "emp-picking-value";

                weightValue.textContent =
                    (moveLine?.peso ?? "0") + " Kg";

                weight.append(
                    weightLabel,
                    weightValue
                );

                firstRow.append(
                    product,
                    weight
                );

                // SEGUNDA LINHA

                const secondRow =
                    document.createElement("div");

                secondRow.className =
                    "emp-picking-row";

                const lot =
                    document.createElement("div");

                lot.className =
                    "emp-picking-field";

                const lotLabel =
                    document.createElement("span");

                lotLabel.className =
                    "emp-picking-label";

                lotLabel.textContent =
                    "Lote";

                const lotValue =
                    document.createElement("strong");

                lotValue.className =
                    "emp-picking-value";

                lotValue.textContent =
                    moveLine?.lot_id?.[1] ?? "Sem lote";

                lot.append(
                    lotLabel,
                    lotValue
                );

                const quantity =
                    document.createElement("div");

                quantity.className =
                    "emp-picking-field";

                const quantityLabel =
                    document.createElement("span");

                quantityLabel.className =
                    "emp-picking-label";

                quantityLabel.textContent =
                    "Quantidade";

                const quantityValue =
                    document.createElement("strong");

                quantityValue.className =
                    "emp-picking-value";

                quantityValue.textContent =
                    moveLine?.qty_done ?? "0";

                quantity.append(
                    quantityLabel,
                    quantityValue
                );

                secondRow.append(
                    lot,
                    quantity
                );

                info.append(
                    firstRow,
                    secondRow
                );

                if (isReadyToPrintView) {
                    const printPackageButton =
                        document.createElement("button");

                    printPackageButton.type = "button";
                    printPackageButton.className =
                        "secondary-action print-action emp-package-print-button";
                    printPackageButton.innerHTML =
                        AppIcons.svg("print", "action-icon-small") + 'Imprimir Pacote';
                    const shouldRenderPackageButton =
                        isFirstPickingForPackage(
                            picking,
                            packageIdsAlreadyRendered,
                        );

                    printPackageButton.disabled = !hasPackageId(picking);
                    printPackageButton.hidden =
                        hasPackageId(picking) && !shouldRenderPackageButton;
                    printPackageButton.title = hasPackageId(picking)
                        ? "Imprimir etiqueta do pacote"
                        : "Nenhum pacote encontrado para este picking";
                    printPackageButton.addEventListener(
                        "click",
                        (event) => {
                            event.stopPropagation();
                            printPackageLabel(picking);
                        },
                    );

                    pickingItem.append(
                        info,
                        printPackageButton,
                    );
                } else {
                    pickingItem.append(
                        checkbox,
                        info,
                    );
                }

                pickingsList.appendChild(
                    pickingItem
                );

                pickingItem.addEventListener(
                    "click",
                    (event) => {
                        if (event.target === checkbox) {
                            return;
                        }

                        if (checkbox.disabled) {
                            return;
                        }

                        checkbox.checked =
                            !checkbox.checked;

                        checkbox.dispatchEvent(
                            new Event("change", {
                                bubbles: true,
                            })
                        );
                    }
                );
            }

            // =========================
            // CHECKBOX SELECIONAR TODOS
            // =========================

            const selectAllContainer =
                document.createElement("div");

            selectAllContainer.className =
                "emp-select-all-container";

            const selectAllCheckbox =
                document.createElement("input");

            selectAllCheckbox.type =
                "checkbox";

            selectAllCheckbox.className =
                "emp-select-all-checkbox";

            selectAllCheckbox.setAttribute(
                "aria-label",
                "Selecionar todos os pickings"
            );

            selectAllCheckbox.addEventListener(
                "change",
                async () => {
                    const pickingIds =
                        group.pickings
                            .map(
                                (picking) =>
                                    Number(picking.id)
                            )
                            .filter(
                                (id) =>
                                    Number.isInteger(id) &&
                                    id > 0
                            );

                    const moveLineIds =
                        group.pickings
                            .flatMap(
                                (picking) =>
                                    picking.move_lines || []
                            )
                            .map(
                                (moveLine) =>
                                    Number(moveLine.id)
                            )
                            .filter(
                                (id) =>
                                    Number.isInteger(id) &&
                                    id > 0
                            );

                    if (!pickingIds.length) {
                        selectAllCheckbox.checked = false;

                        inventory.showToast(
                            "Nenhum picking foi encontrado.",
                            "!"
                        );

                        return;
                    }

                    if (!moveLineIds.length) {
                        selectAllCheckbox.checked = false;

                        inventory.showToast(
                            "Nenhuma move line foi encontrada nos pickings.",
                            "!"
                        );

                        return;
                    }

                    const selectAllPayload = {
                        picking_ids:
                            pickingIds,

                        move_line_ids:
                            moveLineIds,
                    };

                    console.log(
                        "Payload enviado para selecionar todos:",
                        selectAllPayload
                    );

                    selectAllCheckbox.disabled = true;

                    try {
                        const result =
                            await inventory.runAction(
                                () => selecionarTodos(
                                    selectAllPayload,
                                ),
                            );

                        console.log(
                            "Todos os pickings selecionados:",
                            result
                        );

                        const pickingItems =
                            pickingsList.querySelectorAll(
                                ".emp-picking-item"
                            );

                        pickingItems.forEach(
                            (pickingItem) => {
                                const checkbox =
                                    pickingItem.querySelector(
                                        ".emp-picking-checkbox"
                                    );

                                if (
                                    checkbox &&
                                    !checkbox.disabled
                                ) {
                                    checkbox.checked = true;
                                }
                            }
                        );

                        selectAllCheckbox.checked = true;

                        inventory.showToast(
                            "Todos os pickings foram selecionados!"
                        );

                    } catch (error) {
                        console.error(
                            "Erro ao selecionar todos os pickings:",
                            error
                        );

                        selectAllCheckbox.checked = false;

                        inventory.showToast(
                            sanitizeToastError(
                                error,
                                "Não foi possível selecionar todos os pickings."
                            ),
                            "!"
                        );

                    } finally {
                        selectAllCheckbox.disabled = false;
                    }
                }
            );

            const selectAllLabel =
                document.createElement("span");

            selectAllLabel.className =
                "emp-select-all-label";

            selectAllLabel.textContent =
                "Selecionar todos";

            selectAllContainer.append(
                selectAllCheckbox,
                selectAllLabel
            );

            if (!isReadyToPrintView) {
                pickingsList.prepend(
                    selectAllContainer
                );
            }

            pvCard.appendChild(pickingsList);

            setupCheckboxChange(pickingsList);

            if (shouldRestoreOpen) {
                pvCard.classList.add("pv-focus-open");
                activePVCard = pvCard;

                // Recria as ações do estado expandido após renderizações.
                showExpandedPVActions();
            }

            // =========================
            // EXPANDIR / RECOLHER PV
            // =========================

            function collapsePV() {
                activePVCard = null;

                pickingsList.classList.add("hidden");
                pvCard.classList.remove("pv-focus-open");

                restoreDefaultPVActions();
            }

            
            function expandPV() {
                const isOpen = !pickingsList.classList.contains("hidden");

                // Mesmo se já estiver aberto, sincroniza os botões.
                if (isOpen) {
                    showExpandedPVActions();
                    return;
                }

                if (activePVCard && activePVCard !== pvCard) {
                    return;
                }

                activePVCard = pvCard;

                pickingsList.classList.remove("hidden");
                pvCard.classList.add("pv-focus-open");

                // Atualiza as ações sempre que o PV é expandido.
                showExpandedPVActions();

                scrollToExpandedPV(pvCard);
            }

            header.addEventListener("click", (event) => {
                if (event.target.closest("button")) {
                    return;
                }

                if (pickingsList.classList.contains("hidden")) {
                    return;
                }

                collapsePV();
            });

            container.appendChild(pvCard);
        }
    }

    function handleAfterRender(visibleRecords) {
        try {
            const records =
                window.AppInventory.getRecords
                    ? window.AppInventory.getRecords()
                    : [];
            const filteredRecords = Array.isArray(visibleRecords)
                ? visibleRecords
                : records;

            const isReadyToPrintView =
                document.querySelector(".dashboard-card.ready-to-print.active") !== null;

            const groupsToRender = isReadyToPrintView
                ? buildPVGroupsData(
                    filteredRecords.filter((record) => isReadyToPrintRecord(record)),
                )
                : buildPVGroupsData(filteredRecords);

            buildPVGroups(records);
            renderPVGroupsDOM(groupsToRender, isReadyToPrintView);
        } catch (error) {
            console.error(
                "Erro ao processar renderização dos PVs no empacotamento:",
                error
            );
        }
    }

    inventory.configure({
        onRecordsReplaced,
        onAfterRender: handleAfterRender,
        enhanceCard,
        isReadyToPrint: isReadyToPrintRecord,
        isInProgress: isInProgressRecord,
        getDashboardCount: getPedidoVendaCount,
        getReadyToPrintCount: getReadyToPrintPedidoVendaCount,
        refreshRecords,
    });
}());
