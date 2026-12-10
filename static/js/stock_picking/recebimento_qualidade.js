(function () {
    "use strict";

    const inventory = window.AppInventory;
    if (!inventory) {
        console.error("O controlador compartilhado do inventário não foi carregado.");
        return;
    }

    function getPhotoInstructions(picking) {
        if (getRequiredPhotoCount(picking) === 2) {
            return [
                "Tirar foto do PRODUTO DENTRO DA EMBALAGEM",
                "Tirar foto da AMOSTRAGEM",
            ];
        }

        return [
            "Tirar foto da EMBALAGEM",
            "Tirar foto do PRODUTO",
            "Tirar foto da AMOSTRAGEM",
        ];
    }

    let filteredPickingIds = null;
    let currentPhotoPickingId = null;
    let currentPhotoIndex = null;

    function hasValidPrintLocation(localValue) {
        const normalized = String(localValue ?? "").trim();
        return Boolean(normalized) && normalized !== "Não definido" && normalized !== "CD/STO";
    }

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

    function startPrintButtonAttention(button) {
        if (!button || button.dataset.printButtonPrinted === "true") {
            return;
        }

        if (button.dataset.printButtonShakeTimer) {
            return;
        }

        button.dataset.printButtonShakeTimer = String(
            window.setInterval(() => {
                if (!button || !button.isConnected) {
                    stopPrintButtonAttention(button);
                    return;
                }

                if (button.dataset.printButtonPrinted === "true") {
                    stopPrintButtonAttention(button);
                    return;
                }

                if (button.dataset.stopPrintShake === "true") {
                    stopPrintButtonAttention(button);
                    return;
                }

                triggerPrintButtonShake(button);
            }, 2000),
        );
    }

    function stopPrintButtonAttention(button) {
        if (!button || !button.dataset.printButtonShakeTimer) {
            return;
        }

        window.clearInterval(Number(button.dataset.printButtonShakeTimer));
        delete button.dataset.printButtonShakeTimer;
        button.classList.remove("print-action-shaking");
    }

    function markPrintButtonPrinted(button) {
        if (!button) {
            return;
        }

        button.dataset.printButtonPrinted = "true";
        button.dataset.stopPrintShake = "true";
        stopPrintButtonAttention(button);
        button.classList.remove("print-action-shaking");
    }
    // Cada item: { id, source, src }. Fotos já registradas no Odoo têm id e
    // source: "picture" (stock.picking.picture) ou "check" (campo picture do
    // ponto de controle, quality.check). Foto nova tirada nesta sessão:
    // id null.
    let photoSession = [];
    let photosSaving = false;
    // true quando o modal foi aberto com fotos já registradas (alteração).
    let editingPhotos = false;
    let originalPhotoIds = [];
    let barcodeScanner = null;
    let barcodeScannerActive = false;
    let barcodeScannerPickingId = null;
    let inventoryLocations = [];
    let selectedLocationId = null;
    let locationsLoading = false;

    function normalizeRecord(record) {
        return {
            ...record,
            photos: [],
            photosRegistered: Boolean(record.photosRegistered),
            photoCount: Number(record.photoCount || 0),
            local: record.local || null,
            barcodeRegistered: Boolean(record.barcodeRegistered),
        };
    }

    // Campo x_studio_possui_beneficiamento do Odoo: True (ou equivalente) = picking de beneficiamento.
    function hasBeneficiamento(picking) {
        const raw = picking?.x_studio_possui_beneficiamento;
        return raw === true || raw === 1 || raw === "true" || raw === "1";
    }

    function getRequiredPhotoCount(picking) {
        const isAssignedPicking = String(picking?.state ?? "").trim().toLowerCase() === "assigned";
        const isQualityPicking = Number(picking?.picking_type_id ?? 137) === 137;

        if (isQualityPicking && isAssignedPicking && hasBeneficiamento(picking)) {
            return 2;
        }

        return 3;
    }

    function getPickingStatus(picking) {
        const requiredPhotoCount = getRequiredPhotoCount(picking);

        if (picking.validated) {
            return { label: "CONCLUÍDO", className: "status-completed" };
        }

        const photoCount = Number(picking.photoCount || picking.photos?.length || 0);
        if (photoCount >= requiredPhotoCount && (!picking.photos || picking.photos.every((photo) => photo !== null))) {
            return { label: "PRONTO PARA VALIDAR", className: "status-ready" };
        }
        if (photoCount > 0 || picking.photosRegistered) {
            return { label: "FOTOS CONCLUÍDAS", className: "status-photos" };
        }
        return { label: "AGUARDANDO FOTOS", className: "status-waiting" };
    }

    function enhanceCard(card, picking, context) {

        // Aba "Consultar Beneficiamento" à esquerda do follow-up.
        // Só aparece em pickings de beneficiamento (x_studio_possui_beneficiamento = True).
        if (hasBeneficiamento(picking)) {
            const beneficiamentoTab = document.createElement("button");
            beneficiamentoTab.type = "button";
            beneficiamentoTab.className = "chat-tab beneficiamento-tab";
            beneficiamentoTab.setAttribute("aria-label", "Consultar beneficiamento do registro");
            beneficiamentoTab.title = "Consultar beneficiamento";
            beneficiamentoTab.innerHTML =
                `${AppIcons.svg("screw", "action-icon-small")}<span class="chat-tab-label">Consultar Beneficiamento</span>`;
            beneficiamentoTab.addEventListener("click", () => openBeneficiamentoModal(picking));
            context.tabs.prepend(beneficiamentoTab);
        }

        const product = context.main.querySelector(".product-info");

        // TARJA ESTOQUE — tag Odoo ID 35
        const hasEstoqueTag = (picking.tagIds || [])
            .some((tagId) => Number(tagId) === 35);

        if (hasEstoqueTag) {

            card.classList.add("has-estoque-tag");
            // Evita duplicar a tarja caso o card seja reutilizado.
            card.querySelector(".estoque-glass-banner")?.remove();

            const estoqueBanner = document.createElement("div");
            estoqueBanner.className = "estoque-glass-banner";
            estoqueBanner.innerHTML = `${AppIcons.svg("package")}<span>ESTOQUE</span>`;
            estoqueBanner.setAttribute("aria-label", "Picking de estoque");

            // Permite posicionar a tarja em relação ao picking.
            card.style.position = "relative";

            // Cria uma área de recorte independente da chat-tab.
            let bannerClip = card.querySelector(".estoque-banner-clip");

            if (!bannerClip) {
                bannerClip = document.createElement("div");
                bannerClip.className = "estoque-banner-clip";
                card.appendChild(bannerClip);
            }

            bannerClip.replaceChildren(estoqueBanner);
        }

        context.replacePrimaryActions([
            context.createAction({
                className: "main-action photo-action",
                label: picking.photosRegistered ? "ALTERAR FOTOS" : "FOTOS",
                icon: AppIcons.svg("camera"),
                disabled: Boolean(picking.validated),
                onClick: () => openPhotoModal(picking),
            }),
        ]);

        context.addSecondaryAction(
            context.createQualityAction(
                "secondary-action quality-action",
                !picking.photosRegistered,
            ),
        );

        const shouldAnimatePrintButton = hasValidPrintLocation(picking.local);

        const printButton = context.createAction({
            className: "secondary-action print-action",
            label: "IMPRIMIR ETIQUETA",
            icon: AppIcons.svg("print"),
            onClick: () => openPrintLabelModal(picking, printButton),
        });

        printButton.dataset.stopPrintShake = shouldAnimatePrintButton ? "false" : "true";
        if (inventory.hasPrintedLabel(picking.id)) {
            // Etiqueta já impressa nesta sessão: mantém o botão sem animação após recarregar.
            markPrintButtonPrinted(printButton);
        } else if (shouldAnimatePrintButton) {
            stopPrintButtonAttention(printButton);
            startPrintButtonAttention(printButton);
        } else {
            stopPrintButtonAttention(printButton);
        }

        context.addSecondaryAction(printButton);

        context.addSecondaryAction(
            context.createAction({
                className: "main-action barcode-scanner-action",
                label: "LER CÓDIGO",
                icon: AppIcons.svg("scan"),
                ariaLabel: "Ler código de barras",
                disabled: !picking.photosRegistered,
                onClick: () => openBarcodeScanner(picking.id),
            }),
        );

        const validationButton = context.createValidationAction(
            "main-action validation-action",
            !picking.photosRegistered ||
                !picking.local ||
                picking.local === "CD/STO" ||
                !inventory.hasPrintedLabel(picking.id),
        );

        context.addSecondaryAction(validationButton);

        const secondaryInfoRow = document.createElement("div");
        secondaryInfoRow.className = "secondary-info-row";

        // LOCAL
        const localBox = document.createElement("div");
        localBox.className = "local-box";

        const localLabel = document.createElement("div");
        localLabel.className = "local-label";
        localLabel.textContent = "Local";

        const localValue = document.createElement("div");
        localValue.className = "local-value";
        localValue.textContent =
            picking.local && picking.local !== "CD/STO"
                ? picking.local
                : "Não definido";

        localBox.appendChild(localLabel);
        localBox.appendChild(localValue);

        // RESULT PACKAGE
        const resultPackageBox = document.createElement("div");
        resultPackageBox.className = "result-package-box";

        const resultPackageLabel = document.createElement("div");
        resultPackageLabel.className = "result-package-label";
        resultPackageLabel.textContent = "Embalagem";

        const resultPackageValue = document.createElement("div");
        resultPackageValue.className = "result-package-value";

        resultPackageValue.textContent =
            picking.resultPackageName ||
            "Não definido";

        resultPackageBox.appendChild(resultPackageLabel);
        resultPackageBox.appendChild(resultPackageValue);

        // Adiciona os dois na mesma linha
        secondaryInfoRow.appendChild(localBox);
        secondaryInfoRow.appendChild(resultPackageBox);

        // Adiciona a segunda linha ao card
        context.main.appendChild(secondaryInfoRow);
    }

    async function beforeValidate(picking) {
        const hasValidLocation =
            picking.local && picking.local !== "CD/STO";
        const requiredPhotoCount = getRequiredPhotoCount(picking);

        if (picking.photosRegistered && hasValidLocation) {
            return true;
        }

        window.AppUI.closeModal("validationModal");

        if (!picking.photosRegistered) {
            inventory.showToast(
                `É necessário registrar pelo menos ${requiredPhotoCount} fotos antes de validar o pedido.`,
                "!",
            );
            return false;
        }

        inventory.showToast(
            "É necessário ler o código ou selecionar o local antes de validar o pedido.",
            "!",
        );
        return false;
    }

    async function refreshRecords({ replaceRecords, showToast }) {
        replaceRecords(await fetchRecords());
        showToast("RECEBIMENTOS ATUALIZADOS");
    }

    async function fetchRecords() {
        const stageKey = document.body.dataset.stageKey;
        const response = await fetch(
            `/api/inventario/pickings/refresh/${encodeURIComponent(stageKey)}`,
            {
                headers: { Accept: "application/json" },
                cache: "no-store",
            },
        );
        const data = await response.json().catch(() => null);
        if (!response.ok || !Array.isArray(data?.records)) {
            throw new Error(data?.detail || "Não foi possível atualizar os recebimentos.");
        }
        return data.records;
    }

    function initializeQualityFeatures() {
        setupSearch();
        setupPhotoControls();
        setupBarcodeScanner();
        setupPrintLabelModal();
    }

    function setupSearch() {
        if (!window.AppUI?.initializeSearch) {
            console.error("A interface compartilhada de pesquisa não foi carregada.");
            return;
        }

        window.AppUI.initializeSearch({
            canInteract: () => !inventory.isActionInProgress(),

            onSearch: (term) => {
                if (!term) {
                    filteredPickingIds = null;
                    inventory.render();
                    return;
                }

                filterByNF(term);
            },

            onClear: () => {
                filteredPickingIds = null;
                inventory.render();
            },
        });
    }

    async function filterByNF(nfNumber) {
        if (inventory.isActionInProgress()) {
            return;
        }
        const clearSearch = document.getElementById("clearSearch");
        try {
            await inventory.runAction(async () => {
                clearSearch?.style.setProperty("display", "block");
                const response = await fetch(
                    `/api/inventario/pickings?nf_number=${encodeURIComponent(nfNumber)}`,
                );
                const data = await response.json().catch(() => null);
                if (!response.ok || !Array.isArray(data)) {
                    throw new Error(data?.detail || "Não foi possível consultar a nota fiscal.");
                }
                filteredPickingIds = data.map((picking) => picking.id);
                inventory.render();
            });
        } catch (error) {
            console.error("Erro ao filtrar por NF:", error);
            filteredPickingIds = [];
            inventory.render();
            inventory.showToast(error.message || "Não foi possível consultar a nota fiscal.", "!");
        }
    }

    function setupPhotoControls() {
        document.getElementById("finishPhotosButton")?.addEventListener("click", savePhotos);
        document.getElementById("photoCameraInput")?.addEventListener("change", handlePhotoSelection);
    }

    // ####################################
    // # CONSULTE BENEFICIAMENTO (ação 1891)
    // ####################################

    function renderBeneficiamentoMessage(text) {
        const body = document.getElementById("beneficiamentoBody");
        if (!body) {
            return;
        }
        const message = document.createElement("div");
        message.className = "beneficiamento-message";
        message.textContent = text;
        body.replaceChildren(message);
    }

    function renderBeneficiamentoFields(fields) {
        const body = document.getElementById("beneficiamentoBody");
        if (!body) {
            return;
        }
        if (!fields.length) {
            renderBeneficiamentoMessage("Nenhuma informação de beneficiamento para este registro.");
            return;
        }
        // Cada campo vira um bloco; o texto é quebrado nas linhas originais do Odoo
        // e as linhas "Rótulo: valor" viram pares. Tudo com textContent (sem HTML).
        const sections = fields.map((field) => {
            const section = document.createElement("div");
            section.className = "beneficiamento-section";

            // O campo "message" não recebe título: o cabeçalho do modal já identifica a consulta.
            if (field.name !== "message") {
                const title = document.createElement("span");
                title.className = "modal-kicker beneficiamento-section-title";
                title.textContent = field.label;
                section.append(title);
            }

            const lines = String(field.value ?? "")
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean);

            lines.forEach((line) => {
                const pair = line.match(/^([^:]{2,80}):\s*(.+)$/);
                if (pair) {
                    const row = document.createElement("div");
                    row.className = "beneficiamento-row";
                    const label = document.createElement("span");
                    label.className = "beneficiamento-row-label";
                    label.textContent = pair[1].trim();
                    const value = document.createElement("span");
                    value.className = "beneficiamento-row-value";
                    value.textContent = pair[2].trim();
                    row.append(label, value);
                    section.append(row);
                } else {
                    const text = document.createElement("p");
                    text.className = "beneficiamento-text";
                    text.textContent = line;
                    section.append(text);
                }
            });

            return section;
        });
        body.replaceChildren(...sections);
    }

    async function openBeneficiamentoModal(picking) {
        const info = document.getElementById("beneficiamentoInfo");
        if (info) {
            info.textContent = `${picking.pv || picking.reference || ""} • ${picking.product || ""}`;
        }
        renderBeneficiamentoMessage("Consultando beneficiamento...");
        window.AppUI.openModal("beneficiamentoModal");

        try {
            const response = await fetch(
                `/api/inventario/pickings/${picking.id}/beneficiamento`,
                {
                    method: "POST",
                    headers: { Accept: "application/json" },
                    cache: "no-store",
                },
            );
            const data = await response.json().catch(() => null);

            if (!response.ok) {
                throw new Error(data?.detail || "Não foi possível consultar o beneficiamento.");
            }

            const title = document.getElementById("beneficiamentoTitle");
            if (title && data.action_name) {
                title.textContent = String(data.action_name).toUpperCase();
            }
            const fields = Array.isArray(data.fields) ? data.fields : [];
            if (!fields.length && data.message) {
                renderBeneficiamentoMessage(data.message);
            } else {
                renderBeneficiamentoFields(fields);
            }
        } catch (error) {
            console.error("Erro ao consultar beneficiamento:", error);
            renderBeneficiamentoMessage(error.message || "Não foi possível consultar o beneficiamento.");
        }
    }

    async function openPhotoModal(picking) {
        if (picking.validated || inventory.isActionInProgress()) {
            return;
        }
        currentPhotoPickingId = picking.id;
        currentPhotoIndex = null;
        photoSession = [];
        photosSaving = false;
        editingPhotos = false;
        originalPhotoIds = [];

        // Picking que já tem fotos: carrega as fotos registradas no Odoo
        // para o usuário excluir/adicionar antes de validar.
        if (picking.photosRegistered || Number(picking.photoCount || 0) > 0) {
            try {
                await inventory.runAction(async () => {
                    const response = await fetch(
                        `/api/inventario/pickings/${encodeURIComponent(picking.id)}/photos`,
                        { headers: { Accept: "application/json" }, cache: "no-store" },
                    );
                    const data = await response.json().catch(() => null);
                    if (!response.ok || !Array.isArray(data?.photos)) {
                        throw new Error(data?.detail || "Não foi possível carregar as fotos registradas.");
                    }
                    photoSession = data.photos.map((photo) => ({
                        id: photo.id,
                        source: photo.source || "picture",
                        src: photo.image,
                    }));
                    originalPhotoIds = photoSession.map((photo) => photo.id);
                    editingPhotos = true;
                });
            } catch (error) {
                console.error("Erro ao carregar fotos:", error);
                inventory.showToast(error.message || "Não foi possível carregar as fotos registradas.", "!");
                return;
            }
        }

        const info = document.getElementById("photoPickingInfo");
        if (info) {
            info.textContent = `${picking.pv} • ${picking.product}`;
        }
        updatePhotoInterface();
        window.AppUI.openModal("photoModal");
    }

    function preparePhotoSelection(input) {
        if (photosSaving) {
            return false;
        }
        currentPhotoIndex = photoSession.length;
        input.value = "";
        return true;
    }

    function handlePhotoSelection(event) {
        const file = event.target.files[0];
        if (!file || currentPhotoIndex === null) {
            return;
        }
        if (!file.type.startsWith("image/")) {
            inventory.showToast("Selecione uma imagem válida.", "!");
            return;
        }

        const reader = new FileReader();
        reader.addEventListener("load", () => {
            photoSession.push({ id: null, source: null, src: reader.result });
            currentPhotoIndex = null;
            updatePhotoInterface();
            inventory.showToast(`FOTO ${photoSession.length} ADICIONADA`);
        });
        reader.addEventListener("error", () => inventory.showToast("Não foi possível carregar a foto.", "!"));
        reader.readAsDataURL(file);
    }

    function updatePhotoInterface() {
        const grid = document.getElementById("photoGrid");
        const finishButton = document.getElementById("finishPhotosButton");
        const progressText = document.getElementById("photoProgressText");
        const progressBar = document.getElementById("photoProgressBar");
        const photoMessage = document.getElementById("photoMessage");
        const photoInstruction = document.getElementById("photoInstruction");
        const cameraInput = document.getElementById("photoCameraInput");
        if (!grid || !finishButton || !progressText || !progressBar || !photoMessage || !photoInstruction || !cameraInput) {
            return;
        }

        grid.replaceChildren(...photoSession.map((photo, index) => {
            const slot = document.createElement("div");
            slot.className = "photo-slot";
            const preview = document.createElement("img");
            preview.className = "photo-preview";
            preview.src = photo.src;
            preview.alt = `Foto ${index + 1}`;
            const removeButton = document.createElement("button");
            removeButton.type = "button";
            removeButton.className = "remove-photo-button";
            removeButton.textContent = "×";
            removeButton.title = "Excluir foto";
            removeButton.addEventListener("click", () => removePhoto(index));
            slot.append(preview, removeButton);
            return slot;
        }));

        const addPhotoButton = document.createElement("label");
        addPhotoButton.className = "add-photo-button";
        addPhotoButton.htmlFor = "photoCameraInput";
        const icon = document.createElement("div");
        icon.className = "camera-icon";
        icon.innerHTML = AppIcons.svg("camera");
        addPhotoButton.append(icon, document.createTextNode("TIRAR FOTO"));
        addPhotoButton.addEventListener("click", (event) => {
            if (!preparePhotoSelection(cameraInput)) {
                event.preventDefault();
            }
        });
        grid.append(addPhotoButton);

        const picking = inventory.getRecord(currentPhotoPickingId) || {};
        const requiredPhotoCount = getRequiredPhotoCount(picking);
        const photoInstructions = getPhotoInstructions(picking);
        const count = photoSession.length;
        progressText.textContent = `${count} FOTOS`;
        photoInstruction.textContent = photoInstructions[count] || "Tirar fotos adicionais, se necessário";
        progressBar.style.width = `${Math.min((count / requiredPhotoCount) * 100, 100)}%`;
        finishButton.disabled = count < requiredPhotoCount || photosSaving;
        photoMessage.textContent = count < requiredPhotoCount
            ? `Faltam ${requiredPhotoCount - count} foto(s). É necessário registrar pelo menos ${requiredPhotoCount} fotos.`
            : `${count} fotos adicionadas. Você pode registrar as fotos.`;
    }

    function removePhoto(index) {
        if (photosSaving || index < 0 || index >= photoSession.length) {
            return;
        }
        photoSession.splice(index, 1);
        updatePhotoInterface();
        inventory.showToast("FOTO REMOVIDA");
    }

    async function savePhotos() {
        const picking = inventory.getRecord(currentPhotoPickingId);
        const finishButton = document.getElementById("finishPhotosButton");
        if (!picking || photosSaving || inventory.isActionInProgress()) {
            return;
        }

        const requiredPhotoCount = getRequiredPhotoCount(picking);
        if (photoSession.length < requiredPhotoCount) {
            inventory.showToast(`É necessário registrar pelo menos ${requiredPhotoCount} fotos.`, "!");
            return;
        }

        const newPhotos = photoSession.filter((photo) => photo.id === null).map((photo) => photo.src);
        const keepPhotoIds = photoSession
            .filter((photo) => photo.id !== null && photo.source !== "check")
            .map((photo) => photo.id);
        const keepCheckIds = photoSession
            .filter((photo) => photo.id !== null && photo.source === "check")
            .map((photo) => photo.id);
        if (
            editingPhotos &&
            newPhotos.length === 0 &&
            keepPhotoIds.length + keepCheckIds.length === originalPhotoIds.length
        ) {
            window.AppUI.closeModal("photoModal");
            inventory.showToast("NENHUMA ALTERAÇÃO NAS FOTOS");
            return;
        }

        photosSaving = true;
        const originalText = finishButton?.textContent;
        if (finishButton) {
            finishButton.disabled = true;
            finishButton.textContent = "REGISTRANDO...";
        }
        try {
            await inventory.runAction(async () => {
                const response = await fetch("/api/inventario/pickings/photos", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        picking_id: picking.id,
                        photos: newPhotos,
                        keep_photo_ids: editingPhotos ? keepPhotoIds : null,
                        keep_check_ids: editingPhotos ? keepCheckIds : null,
                    }),
                });
                const data = await response.json().catch(() => ({}));
                if (!response.ok) {
                    throw new Error(data.detail || "Não foi possível registrar as fotos.");
                }
                const savedPhotoCount = Number(data.photo_count ?? photoSession.length);
                const wasEditing = editingPhotos;
                picking.photosRegistered = true;
                picking.photoCount = savedPhotoCount;
                window.AppUI.closeModal("photoModal");
                photoSession = [];
                currentPhotoIndex = null;
                editingPhotos = false;
                originalPhotoIds = [];

                // Recarrega a lista para refletir o estado atual das fotos no Odoo.
                try {
                    inventory.replaceRecords(await fetchRecords());
                } catch (refreshError) {
                    console.warn("Fotos registradas, mas não foi possível atualizar a lista:", refreshError);
                    inventory.render();
                }
                inventory.showToast(
                    wasEditing
                        ? "FOTOS ATUALIZADAS COM SUCESSO"
                        : `${savedPhotoCount} FOTOS REGISTRADAS COM SUCESSO`,
                );
            });
        } catch (error) {
            console.error("Erro ao registrar fotos:", error);
            inventory.showToast(error.message || "Não foi possível registrar as fotos.", "!");
        } finally {
            photosSaving = false;
            if (finishButton) {
                finishButton.disabled = photoSession.length < requiredPhotoCount;
                finishButton.textContent = originalText;
            }
        }
    }

    function setupBarcodeScanner() {
        if (
            !document.getElementById("barcodeScannerVideo") ||
            !document.getElementById("barcodeScannerStatus")
        ) {
            return;
        }

        window.addEventListener("pagehide", () => {
            stopBarcodeScanner(true);
        });

        document.addEventListener("app:modal-close", (event) => {
            if (event.detail?.id === "barcodeScannerModal") {
                stopBarcodeScanner(true);
                resetLocationSelection();
                showBarcodeScannerView();
            }
        });

        document
            .getElementById("chooseLocationButton")
            ?.addEventListener(
                "click",
                openLocationSelection,
            );

        document
            .getElementById("backToBarcodeButton")
            ?.addEventListener(
                "click",
                backToBarcodeScanner,
            );

        document
            .getElementById("confirmLocationButton")
            ?.addEventListener(
                "click",
                confirmLocationSelection,
            );

        document
            .getElementById("locationSearchInput")
            ?.addEventListener("input", filterLocationList);
    }

    async function openLocationSelection() {
        if (!barcodeScannerPickingId || inventory.isActionInProgress()) {
            return;
        }

        // Para a câmera, mas mantém o pickingId
        stopBarcodeScanner(false);

        selectedLocationId = null;

        const confirmButton = document.getElementById("confirmLocationButton");

        if (confirmButton) {
            confirmButton.disabled = true;
        }

        showLocationSelectionView();

        await loadInventoryLocations();
    }

    function showBarcodeScannerView() {
        const scannerView = document.getElementById("barcodeScannerView");
        const locationView = document.getElementById("locationSelectionView");

        scannerView?.classList.remove("hidden");
        locationView?.classList.add("hidden");

        const searchInput = document.getElementById("locationSearchInput");

        if (searchInput) {
            searchInput.value = "";
        }

        resetLocationSelection();
    }

    function showLocationSelectionView() {
        const scannerView = document.getElementById("barcodeScannerView");
        const locationView = document.getElementById("locationSelectionView");

        scannerView?.classList.add("hidden");
        locationView?.classList.remove("hidden");
    }

    function backToBarcodeScanner() {
        showBarcodeScannerView();

        const pickingId = barcodeScannerPickingId;

        if (pickingId) {
            openBarcodeScanner(pickingId);
        }
    }

    async function loadInventoryLocations() {
        const list = document.getElementById("locationList");
        const status = document.getElementById("locationSelectionStatus");

        if (!list || locationsLoading) {
            return;
        }

        locationsLoading = true;

        list.innerHTML = `
            <div class="location-list-message">
                CARREGANDO LOCAIS...
            </div>
        `;

        if (status) {
            status.textContent = "";
        }   

        try {
            await inventory.runAction(async () => {
                const response = await fetch(
                    `/api/inventario/pickings/${barcodeScannerPickingId}/location`,
                    {
                        headers: {
                            Accept: "application/json",
                        },
                        cache: "no-store",
                    },
                );

                const data = await response.json().catch(() => null);

                if (!response.ok || !Array.isArray(data)) {
                    throw new Error(
                        data?.detail ||
                        "Não foi possível carregar os locais.",
                    );
                }

                inventoryLocations = data;
                renderLocationList(inventoryLocations);
            });
        } catch (error) {
            console.error("Erro ao carregar locais:", error);

            list.innerHTML = `
                <div class="location-list-message">
                    ${error.message || "Não foi possível carregar os locais."}
                </div>
            `;

            inventory.showToast(
                error.message ||
                "Não foi possível carregar os locais.",
                "!",
            );

        } finally {
            locationsLoading = false;
        }
    }

    function renderLocationList(locations) {
        const list = document.getElementById("locationList");

        if (!list) {
            return;
        }

        if (!locations.length) {
            list.innerHTML = `
                <div class="location-list-message">
                    NENHUM LOCAL ENCONTRADO.
                </div>
            `;
            return;
        }

        list.replaceChildren(
            ...locations.map((location) => {
                const button = document.createElement("button");

                button.type = "button";
                button.className = "location-option";

                if (
                    Number(location.id) ===
                    Number(selectedLocationId)
                ) {
                    button.classList.add("selected");
                }

                const name = document.createElement("span");
                name.className = "location-option-name";
                name.textContent = location.name;

                const check = document.createElement("span");
                check.className = "location-option-check";
                check.innerHTML = AppIcons.svg("check");

                button.append(name, check);

                button.addEventListener("click", () => {
                    selectLocation(location);
                });

                return button;
            }),
        );
    }

    function selectLocation(location) {
        selectedLocationId = Number(location.id);

        const searchInput = document.getElementById(
            "locationSearchInput",
        );

        const term = searchInput?.value?.trim().toLowerCase() || "";

        renderLocationList(
            getFilteredLocations(term),
        );

        const confirmButton = document.getElementById(
            "confirmLocationButton",
        );

        if (confirmButton) {
            confirmButton.disabled = false;
        }

        const status = document.getElementById(
            "locationSelectionStatus",
        );

        if (status) {
            status.textContent =
                `LOCAL SELECIONADO: ${location.name}`;
        }
    }

    function filterLocationList(event) {
        const term = event.target.value.trim().toLowerCase();

        renderLocationList(
            getFilteredLocations(term),
        );
    }

    function getFilteredLocations(term) {
        if (!term) {
            return inventoryLocations;
        }

        return inventoryLocations.filter((location) =>
            String(location.name || "")
                .toLowerCase()
                .includes(term),
        );
    }

    async function saveLocationSelection() {
        const pickingId = barcodeScannerPickingId;
        const confirmButton = document.getElementById(
            "confirmLocationButton",
        );

        if (
            !pickingId ||
            !selectedLocationId ||
            inventory.isActionInProgress()
        ) {
            return;
        }

        const location = inventoryLocations.find(
            (item) =>
                Number(item.id) ===
                Number(selectedLocationId),
        );

        if (!location) {
            inventory.showToast(
                "O local selecionado não foi encontrado.",
                "!",
            );
            return;
        }

        const originalText =
            confirmButton?.textContent || "CONFIRMAR";

        if (confirmButton) {
            confirmButton.disabled = true;
            confirmButton.textContent = "SALVANDO...";
        }

        try {
            await inventory.runAction(async () => {
                const response = await fetch(
                    `/api/inventario/pickings/${pickingId}/location`,
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                            location_id: selectedLocationId,
                        }),
                    },
                );

                const data = await response.json().catch(
                    () => ({}),
                );
                console.log("Resposta do servidor ao definir local:", data);

                if (!response.ok) {
                    throw new Error(
                        data.detail ||
                        "Não foi possível definir o local.",
                    );
                }

                const picking =  inventory.getRecord(pickingId);

                if (picking) {
                    picking.local = data.local || location.name;
                    picking.barcodeRegistered = Boolean(picking.local);
                }

                window.AppUI.closeModal(
                    "barcodeScannerModal",
                );

                inventory.render();

                inventory.showToast(
                    `LOCAL DEFINIDO: ${
                        data.local || location.name
                    }`,
                );
            });

        } catch (error) {
            console.error(
                "Erro ao definir local manualmente:",
                error,
            );

            inventory.showToast(
                error.message ||
                "Não foi possível definir o local.",
                "!",
            );

        } finally {
            if (confirmButton) {
                confirmButton.disabled =
                    !selectedLocationId;

                confirmButton.textContent =
                    originalText;
            }
        }
    }

    async function confirmLocationSelection() {
        const pickingId = barcodeScannerPickingId;
        const location = inventoryLocations.find(
            (item) =>
                Number(item.id) === Number(selectedLocationId),
        );

        if (!pickingId || !location || inventory.isActionInProgress()) {
            return;
        }

        const confirmed = await window.AppUI.confirmAction({
            kicker: "DEFINIÇÃO DE LOCAL",
            title: "CONFIRMAR LOCAL",
            text: `Deseja definir o local "${location.name}" para este picking?`,
            confirmLabel: "CONFIRMAR LOCAL",
        });
        if (confirmed) {
            await saveLocationSelection();
        }
    }
    
    function resetLocationSelection() {
        selectedLocationId = null;

        const confirmButton = document.getElementById(
            "confirmLocationButton",
        );

        if (confirmButton) {
            confirmButton.disabled = true;
            confirmButton.textContent = "CONFIRMAR";
        }

        const status = document.getElementById(
            "locationSelectionStatus",
        );

        if (status) {
            status.textContent = "";
        }

        const list = document.getElementById(
            "locationList",
        );

        if (
            list &&
            inventoryLocations.length
        ) {
            renderLocationList(
                inventoryLocations,
            );
        }
    }

    async function openBarcodeScanner(pickingId) {
        if (barcodeScannerActive || !inventory.getRecord(pickingId)) {
            return;
        }

        barcodeScannerPickingId = pickingId;
        selectedLocationId = null;
        showBarcodeScannerView();

        const video = document.getElementById("barcodeScannerVideo");
        const status = document.getElementById("barcodeScannerStatus");
        if (!video || !status) {
            return;
        }

        window.AppUI.openModal("barcodeScannerModal");
        status.textContent = "Solicitando acesso à câmera...";
        barcodeScannerActive = true;
        const scanner = window.AppUI.createBarcodeScanner({
            video,
            onResult: handleBarcodeScanResult,
            onError: (error) => {
                status.textContent = getBarcodeScannerErrorMessage(error);
            },
        });
        barcodeScanner = scanner;
        try {
            await scanner.start();
            if (!barcodeScannerActive || barcodeScanner !== scanner) {
                scanner.stop();
            }
        } catch (error) {
            if (barcodeScanner === scanner) {
                barcodeScannerActive = false;
                barcodeScanner = null;
                status.textContent = getBarcodeScannerErrorMessage(error);
                console.error("Erro ao iniciar o leitor de código de barras:", error);
            }
        }
    }

    async function handleBarcodeScanResult(result) {
        if (!barcodeScannerActive || !result) {
            return;
        }
        const barcode = result.getText?.().trim();
        if (!barcode) {
            return;
        }
        const pickingId = barcodeScannerPickingId;
        const status = document.getElementById("barcodeScannerStatus");
        if (!pickingId || !status) {
            return;
        }

        barcodeScannerActive = false;
        status.textContent = "Enviando código lido...";
        try {
            await inventory.runAction(async () => {
                const response = await fetch(
                    `/api/inventario/pickings/${pickingId}/barcode`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ barcode }),
                    },
                );

                const data = await response.json().catch(() => ({}));

                if (!response.ok) {
                    throw new Error(
                        data.detail || "Não foi possível enviar o código lido.",
                    );
                }

                const picking = inventory.getRecord(pickingId);

                if (picking) {
                    picking.local = data.local || null;
                    picking.barcodeRegistered = Boolean(data.local);
                }

                window.AppUI.closeModal("barcodeScannerModal");
                inventory.render();

                inventory.showToast(
                    `LOCAL DEFINIDO: ${data.local || "Não definido"}`
                );
            });
        } catch (error) {
            console.error("Erro ao enviar código de barras:", error);

            status.textContent =
                error.message ||
                "Não foi possível enviar o código. Tente novamente.";

            barcodeScannerActive = true;
        }
    }

    function stopBarcodeScanner(clearPicking = false) {
        barcodeScannerActive = false;

        barcodeScanner?.stop();
        barcodeScanner = null;

        if (clearPicking) {
            barcodeScannerPickingId = null;
        }
    }

    function getBarcodeScannerErrorMessage(error) {
        if (error?.name === "NotAllowedError" || error?.name === "SecurityError") {
            return "Permita o acesso à câmera para realizar a leitura.";
        }
        if (error?.name === "NotFoundError" || error?.name === "OverconstrainedError") {
            return "Nenhuma câmera compatível foi encontrada.";
        }
        return "Não foi possível iniciar a câmera. Tente novamente.";
    }

    // ####################################
    // # MODAL DE QUANTIDADE DE ETIQUETAS
    // ####################################

    const MAX_LABEL_COPIES = 50;
    let printLabelPicking = null;
    let printLabelButton = null;

    function setupPrintLabelModal() {
        document.getElementById("printLabelForm")?.addEventListener("submit", submitPrintLabel);

        document.addEventListener("app:modal-close", (event) => {
            if (event.detail?.id === "printLabelModal") {
                printLabelPicking = null;
                printLabelButton = null;
            }
        });
    }

    function openPrintLabelModal(picking, button = null) {
        if (inventory.isActionInProgress()) {
            return;
        }

        printLabelPicking = picking;
        printLabelButton = button;

        const quantityInput = document.getElementById("printLabelQuantity");
        const pickingInfo = document.getElementById("printLabelPickingInfo");

        if (quantityInput) {
            quantityInput.value = "1";
        }

        if (pickingInfo) {
            pickingInfo.textContent = `${picking?.pv || picking?.reference || "-"} • ${picking?.product || ""}`;
        }

        window.AppUI.openModal("printLabelModal");
        quantityInput?.focus();
        quantityInput?.select();
    }

    async function submitPrintLabel(event) {
        event.preventDefault();

        const picking = printLabelPicking;
        const button = printLabelButton;
        if (!picking || inventory.isActionInProgress()) {
            return;
        }

        const rawValue = document.getElementById("printLabelQuantity")?.value;
        const copies = Number(rawValue);

        if (!Number.isInteger(copies) || copies < 1) {
            inventory.showToast("Informe uma quantidade de etiquetas válida (mínimo 1).", "!");
            return;
        }

        if (copies > MAX_LABEL_COPIES) {
            inventory.showToast(`A quantidade máxima é de ${MAX_LABEL_COPIES} etiquetas por impressão.`, "!");
            return;
        }

        window.AppUI.closeModal("printLabelModal");
        await printLabel(picking, button, copies);
    }

    function createPrintSessionId() {
        if (window.crypto?.randomUUID) {
            return window.crypto.randomUUID();
        }
        return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    }

    async function printLabel(picking, button = null, copies = 1) {
        if (inventory.isActionInProgress()) {
            return;
        }
        try {
            await inventory.runAction(async () => {
                const response = await fetch(
                    `/api/inventario/${picking.id}/imprimir-etiqueta`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                    },
                );
                const data = await response.json().catch(() => ({}));
                if (!response.ok) {
                    throw new Error(data.detail || "Não foi possível imprimir a etiqueta.");
                }
                if (!data.iot_url || !data.payload) {
                    throw new Error("Resposta inválida do servidor para impressão.");
                }

                // O documento é gerado uma única vez no Odoo e enviado ao IoT
                // uma vez por cópia, em sequência, para manter a ordem na impressora.
                for (let copy = 1; copy <= copies; copy += 1) {
                    const payload = {
                        ...data.payload,
                        params: {
                            ...data.payload.params,
                            session_id: copy === 1
                                ? data.payload.params?.session_id
                                : createPrintSessionId(),
                        },
                    };

                    const iotResponse = await fetch(data.iot_url, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(payload),
                    });
                    if (!iotResponse.ok) {
                        const body = await iotResponse.json().catch(() => iotResponse.statusText);
                        const sentInfo = copy > 1 ? ` (${copy - 1} de ${copies} enviada(s))` : "";
                        throw new Error(`Erro IoT: ${iotResponse.status} - ${JSON.stringify(body)}${sentInfo}`);
                    }
                }
                inventory.markLabelPrinted(picking.id);
                if (button) {
                    markPrintButtonPrinted(button);
                }

                inventory.render();

                inventory.showToast(
                    copies === 1
                        ? `ETIQUETA DO ${picking.pv} ENVIADA PARA IMPRESSÃO`
                        : `${copies} ETIQUETAS DO ${picking.pv} ENVIADAS PARA IMPRESSÃO`,
                );
            });
        } catch (error) {
            console.error("Erro ao imprimir etiqueta:", error);
            inventory.showToast(error.message || "Não foi possível imprimir a etiqueta.", "!");
        }
    }

    inventory.configure({
        beforeValidate,
        enhanceCard,
        canEditQuantity: false, // Mantém o campo de quantidade somente visual, como na etapa de separação.
        getSectionTitle: (filter) => filter === "andamento"
            ? "PEDIDOS EM ANDAMENTO"
            : "PEDIDOS PENDENTES",
        getStatus: getPickingStatus,
        isInProgress: (picking) => !picking.validated && picking.photosRegistered,
        matchesRecord: (picking) => (
            filteredPickingIds === null || filteredPickingIds.includes(picking.id)
        ),
        normalizeRecord,
        onInitialized: initializeQualityFeatures,
        refreshRecords,
        resultText: (count) => `${count} ${count === 1 ? "pedido" : "pedidos"}`,
        validationSuccessMessage: () => "PEDIDO VALIDADO COM SUCESSO",
        validationText: (picking) => `Deseja realmente validar o pedido ${picking.pv}?`,
    });
}());