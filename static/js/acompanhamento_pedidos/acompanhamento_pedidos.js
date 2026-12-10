(function () {
    "use strict";

    // Títulos exibidos acima da tabela para cada card de resumo.
    const SECTION_TITLES = {
        todos: "TODOS OS PEDIDOS",
        atrasado: "ENTREGA HOJE OU ATRASADA",
        amanha: "ENTREGA AMANHÃ",
        "no-prazo": "PEDIDOS NO PRAZO",
    };

    // Quantidade de colunas da tabela de itens (usada no carregamento).
    const ITEM_COLUMNS = 14;
    const SKELETON_ROWS = 6;

    const quantityFormat = new Intl.NumberFormat("pt-BR", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    });

    function formatQuantity(value) {
        return quantityFormat.format(Number(value) || 0);
    }

    // Cria uma célula de texto. Campos vazios mostram um traço discreto.
    function textCell(value, className) {
        const cell = document.createElement("td");
        if (className) {
            cell.className = className;
        }
        if (value === "" || value === null || value === undefined) {
            cell.classList.add("item-empty");
            cell.textContent = "—";
        } else {
            cell.textContent = value;
            cell.title = value;
        }
        return cell;
    }

    function badgeCell(text, className) {
        const cell = document.createElement("td");
        if (!text) {
            return textCell("");
        }
        const badge = document.createElement("span");
        badge.className = className;
        badge.textContent = text;
        cell.appendChild(badge);
        return cell;
    }

    function initializeOrdersPage() {
        const layout = document.getElementById("ordersLayout");
        const rows = Array.from(document.querySelectorAll(".order-row"));
        const cards = Array.from(document.querySelectorAll(".orders-dashboard .dashboard-card"));
        const sectionTitle = document.getElementById("currentSection");
        const resultCount = document.getElementById("resultCount");
        const emptyState = document.getElementById("emptyState");
        const tableWrapper = document.querySelector(".orders-pane-main .orders-table-wrapper");

        const detail = document.getElementById("orderDetail");
        const detailTitle = document.getElementById("orderDetailTitle");
        const detailPartner = document.getElementById("orderDetailPartner");
        const detailDelivery = document.getElementById("orderDetailDelivery");
        const detailSummary = document.getElementById("orderDetailSummary");
        const detailClose = document.getElementById("orderDetailClose");
        const detailMessage = document.getElementById("orderDetailMessage");
        const detailTableWrapper = detail.querySelector(".detail-table-wrapper");
        const itemsBody = document.getElementById("orderItemsBody");

        const purchaseModal = document.getElementById("purchaseModal");
        const purchaseTitle = document.getElementById("purchaseModalTitle");
        const purchaseSubtitle = document.getElementById("purchaseModalSubtitle");
        const purchaseBody = document.getElementById("purchaseModalBody");

        let activeFilter = "todos";
        let selectedRow = null;
        // Identifica a última requisição: respostas de pedidos clicados antes são descartadas.
        let requestToken = 0;
        let purchaseToken = 0;

        // =====================================================
        //  PRIMEIRA TELA: filtro pelos cards de resumo
        // =====================================================

        function applyFilters() {
            let visible = 0;

            rows.forEach((row) => {
                const show = activeFilter === "todos" || row.dataset.status === activeFilter;
                row.classList.toggle("hidden", !show);
                if (show) {
                    visible += 1;
                }
            });

            sectionTitle.textContent = SECTION_TITLES[activeFilter];
            resultCount.textContent = `${visible} ${visible === 1 ? "pedido" : "pedidos"}`;
            emptyState.classList.toggle("hidden", visible > 0);
            tableWrapper.classList.toggle("hidden", visible === 0);
        }

        cards.forEach((card) => {
            card.addEventListener("click", () => {
                activeFilter = card.dataset.filter;
                cards.forEach((item) => item.classList.toggle("active", item === card));
                applyFilters();
            });
        });

        // =====================================================
        //  SEGUNDA TELA: itens do pedido selecionado
        // =====================================================

        function showMessage(text, isError) {
            itemsBody.replaceChildren();
            detailTableWrapper.classList.add("hidden");
            detailMessage.textContent = text;
            detailMessage.classList.toggle("error", Boolean(isError));
            detailMessage.classList.remove("hidden");
        }

        function showSkeleton() {
            detailMessage.classList.add("hidden");
            detailTableWrapper.classList.remove("hidden");
            detailTableWrapper.scrollTo({ top: 0, left: 0 });
            detailSummary.replaceChildren();

            const fragment = document.createDocumentFragment();
            for (let index = 0; index < SKELETON_ROWS; index += 1) {
                const row = document.createElement("tr");
                row.className = "skeleton-row";
                for (let column = 0; column < ITEM_COLUMNS; column += 1) {
                    const cell = document.createElement("td");
                    const bar = document.createElement("span");
                    bar.className = "skeleton-bar";
                    bar.style.setProperty("--w", `${50 + ((index + column) % 4) * 18}px`);
                    cell.appendChild(bar);
                    row.appendChild(cell);
                }
                fragment.appendChild(row);
            }
            itemsBody.replaceChildren(fragment);
        }

        function summaryChip(label, value, className, index) {
            const chip = document.createElement("span");
            chip.className = `summary-chip ${className || ""}`.trim();
            chip.style.setProperty("--i", index);
            const strong = document.createElement("strong");
            strong.textContent = value;
            chip.append(strong, document.createTextNode(label));
            return chip;
        }

        // Totais do pedido e quantos itens estão em cada etapa do inventário.
        function renderSummary(items) {
            const totalQuantity = items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
            const totalInvoiced = items.reduce((sum, item) => sum + (Number(item.qty_invoiced) || 0), 0);

            const stages = new Map();
            items.forEach((item) => {
                const key = `${item.stage || "Sem etapa"}|${item.stage_waiting ? 1 : 0}`;
                stages.set(key, (stages.get(key) || 0) + 1);
            });

            const chips = [
                summaryChip(items.length === 1 ? "item" : "itens", items.length, "", 0),
                summaryChip("qtde", formatQuantity(totalQuantity), "", 1),
                summaryChip("faturada", formatQuantity(totalInvoiced), "", 2),
            ];
            Array.from(stages.entries()).forEach(([key, count], index) => {
                const [stage, waiting] = key.split("|");
                const label = waiting === "1" ? `${stage} (aguardando)` : stage;
                const className = stage === "Sem etapa" ? "" : waiting === "1" ? "waiting" : "stage";
                chips.push(summaryChip(label, count, className, index + 3));
            });
            detailSummary.replaceChildren(...chips);
        }

        function renderItems(items) {
            if (!items.length) {
                showMessage("Este pedido não possui itens.");
                return;
            }

            const fragment = document.createDocumentFragment();
            items.forEach((item, index) => {
                const row = document.createElement("tr");
                row.className = `item-row status-${item.delivery_status}`;
                row.style.setProperty("--i", Math.min(index, 20));

                row.append(
                    textCell(item.order_name),
                    item.stage
                        ? badgeCell(item.stage, item.stage_waiting ? "stage-pill waiting" : "stage-pill")
                        : textCell(""),
                    item.commitment_date
                        ? badgeCell(item.commitment_date, `delivery-badge ${item.delivery_status}`)
                        : textCell(""),
                    textCell(item.product_code, "item-product"),
                    textCell(formatQuantity(item.quantity), "numeric"),
                    textCell(formatQuantity(item.qty_invoiced), "numeric"),
                    textCell(item.uom),
                    textCell(item.supplier, "item-supplier"),
                    textCell(item.requires_certificate),
                    textCell(item.qty_to_buy, "numeric"),
                    purchaseCell(item),
                    textCell(item.lot),
                    textCell(item.customer_order),
                    textCell(item.customer_product_code),
                );
                // O nome completo do produto aparece ao passar o mouse sobre o código.
                row.children[3].title = item.product_name || item.product_code;
                fragment.appendChild(row);
            });

            detailMessage.classList.add("hidden");
            detailTableWrapper.classList.remove("hidden");
            itemsBody.replaceChildren(fragment);
        }

        async function loadItems(orderId) {
            const token = ++requestToken;
            showSkeleton();

            try {
                const response = await fetch(`/api/acompanhamento-pedidos/${encodeURIComponent(orderId)}/itens`);
                const data = await response.json().catch(() => ({}));
                if (token !== requestToken) {
                    return;
                }
                if (!response.ok) {
                    throw new Error(data.detail || "Não foi possível carregar os itens do pedido.");
                }
                renderSummary(data.items);
                renderItems(data.items);
            } catch (error) {
                if (token === requestToken) {
                    showMessage(error.message || "Não foi possível carregar os itens do pedido.", true);
                }
            }
        }

        // =====================================================
        //  MODAL DA ORDEM DE COMPRA (abre sobre a tela da direita)
        // =====================================================

        // Célula "Ordem de Compra": botão CONSULTAR quando o item tem pedido de compra.
        function purchaseCell(item) {
            if (!item.has_purchase_order || !item.product_id) {
                return textCell("");
            }
            const cell = document.createElement("td");
            const button = document.createElement("button");
            button.type = "button";
            button.className = "consult-button";
            button.textContent = "CONSULTAR";
            button.addEventListener("click", () => openPurchaseModal(item));
            cell.appendChild(button);
            return cell;
        }

        // Ícones (traço) usados nos blocos do modal.
        const ICONS = {
            calendar: '<path d="M7 3v3M17 3v3M4 9h16"/><rect x="4" y="5" width="16" height="16" rx="3"/>',
            truck: '<path d="M3 7h11v9H3zM14 10h4l3 3v3h-7"/><circle cx="7" cy="18" r="1.8"/><circle cx="17" cy="18" r="1.8"/>',
            box: '<path d="M4 8l8-4 8 4-8 4-8-4z"/><path d="M4 8v8l8 4 8-4V8M12 12v8"/>',
            shield: '<path d="M12 3l8 3v6c0 4.5-3.4 7.8-8 9-4.6-1.2-8-4.5-8-9V6l8-3z"/><path d="M9 12l2 2 4-4"/>',
            arrowDown: '<path d="M12 5v14M6 13l6 6 6-6"/>',
            arrowUp: '<path d="M12 19V5M6 11l6-6 6 6"/>',
            check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
            stock: '<path d="M3 21V9l9-6 9 6v12"/><path d="M8 21v-6h8v6M12 7v6M9.5 10.5 12 13l2.5-2.5"/>',
        };

        function element(tag, className, text) {
            const node = document.createElement(tag);
            if (className) {
                node.className = className;
            }
            if (text !== undefined) {
                node.textContent = text;
            }
            return node;
        }

        function icon(name, className) {
            const wrapper = element("span", className || `purchase-icon ${name}`);
            wrapper.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
            return wrapper;
        }

        // Valor de um campo; vazio vira um traço discreto.
        function valueOrDash(value, className) {
            if (value === "" || value === null || value === undefined) {
                return element("span", `${className || ""} item-empty`.trim(), "—");
            }
            return element("span", className, value);
        }

        // Bloco "rótulo + valor" com ícone, usado nas datas e no alerta de qualidade.
        function iconTile(iconName, label, content) {
            const tile = element("div", "purchase-tile");
            const text = element("div", "purchase-tile-text");
            text.append(element("span", "purchase-label", label), content instanceof Node ? content : valueOrDash(content, "purchase-value"));
            tile.append(icon(iconName), text);
            return tile;
        }

        // Data de entrega do pedido de compra (date_planned), com as cores de prazo.
        function deliveryContent(purchase) {
            if (!purchase.delivery_date) {
                return valueOrDash("", "purchase-value");
            }
            return element("span", `delivery-badge ${purchase.delivery_status}`, purchase.delivery_date);
        }

        // Bloco do item (vale para todos os pedidos de compra): produto, unidade e emissão.
        function renderItemBlock(item) {
            const block = element("section", "purchase-item");

            const product = element("div", "purchase-product");
            const productText = element("div", "purchase-product-text");
            productText.append(
                element("span", "purchase-label", "Produto"),
                element("strong", "purchase-product-name", item.product_name || item.product_code),
            );
            const unit = element("div", "purchase-unit");
            unit.append(element("span", "purchase-label", "Unidade"), valueOrDash(item.uom, "purchase-unit-value"));
            product.append(icon("box"), productText, unit);

            const dates = element("div", "purchase-dates");
            dates.appendChild(iconTile("calendar", "Emissão", selectedRow?.dataset.dateOrder || ""));

            block.append(product, dates);
            return block;
        }

        // Compara o recebido com a quantidade do item: falta, sobra ou completo.
        function receiptBalance(item, purchase) {
            const quantity = Number(item.quantity) || 0;
            const received = Number(purchase.received_quantity) || 0;
            const difference = Math.round((received - quantity) * 1000) / 1000;
            const state = difference < 0 ? "is-missing" : difference > 0 ? "is-surplus" : "is-complete";
            const unit = item.uom ? ` ${item.uom}` : "";
            return { quantity, received, difference, state, unit };
        }

        // Saldo do recebimento: seta para baixo (faltando) ou para cima (sobrando).
        function renderBalance(balance) {
            const wrapper = element("div", "purchase-balance");
            if (balance.state === "is-complete") {
                wrapper.append(icon("check", "purchase-balance-icon"), element("strong", "purchase-balance-value", "Completo"));
                return wrapper;
            }
            const missing = balance.state === "is-missing";
            wrapper.append(
                icon(missing ? "arrowDown" : "arrowUp", "purchase-balance-icon"),
                element("strong", "purchase-balance-value", `${formatQuantity(Math.abs(balance.difference))}${balance.unit}`),
                element("span", "purchase-balance-text", missing ? "faltando" : "sobrando"),
            );
            wrapper.setAttribute(
                "aria-label",
                `${formatQuantity(Math.abs(balance.difference))}${balance.unit} ${missing ? "faltando" : "sobrando"}`,
            );
            return wrapper;
        }

        // Recebimento: quantidade pedida x recebida, com barra de progresso e saldo.
        function renderReceipt(balance) {
            const percent = balance.quantity > 0 ? Math.round((balance.received / balance.quantity) * 100) : 0;
            const receipt = element("div", `purchase-receipt ${balance.state}`);

            const head = element("div", "purchase-receipt-head");
            head.append(element("span", "purchase-label", "Recebimento"), renderBalance(balance));

            const bar = element("div", "purchase-progress");
            const fill = element("span", "purchase-progress-fill");
            fill.style.setProperty("--progress", `${Math.min(percent, 100)}%`);
            bar.appendChild(fill);

            const stats = element("div", "purchase-stats");
            [["Quantidade", balance.quantity], ["Quantidade Recebida", balance.received]].forEach(([label, value]) => {
                const stat = element("div", "purchase-stat");
                stat.append(element("span", "purchase-label", label), element("strong", "purchase-value", `${formatQuantity(value)}${balance.unit}`));
                stats.appendChild(stat);
            });

            receipt.append(head, bar, stats);
            return receipt;
        }

        // Aviso de que a quantidade recebida a mais deve ir para o estoque.
        function renderStockAlert(balance) {
            const alert = element("div", "purchase-stock-alert");
            alert.setAttribute("role", "status");
            const text = element("div", "purchase-stock-alert-text");
            text.append(
                element("strong", "", "Quantidade para o estoque"),
                element("span", "", `${formatQuantity(balance.difference)}${balance.unit} recebidos a mais devem ir para o estoque.`),
            );
            alert.append(icon("stock", "purchase-stock-alert-icon"), text);
            return alert;
        }

        // Cartão de um pedido de compra: número e posição, entrega, alerta de qualidade e recebimento.
        function renderPurchaseCard(item, purchase, index) {
            const card = element("section", "purchase-card");
            card.style.setProperty("--i", index + 1);

            const head = element("header", "purchase-card-head");
            const number = element("div", "purchase-number");
            number.append(
                element("span", "purchase-label", "Nr. Pedido"),
                element("strong", "purchase-number-value", purchase.name),
            );
            const supplier = element("div", "purchase-supplier");
            supplier.append(element("span", "purchase-label", "Fornecedor"), valueOrDash(purchase.supplier, "purchase-supplier-value"));
            number.appendChild(supplier);

            const position = element("div", "purchase-position");
            position.appendChild(element("span", "purchase-label", "Posição do Pedido"));
            const tags = element("div", "purchase-tags");
            if ((purchase.tags || []).length) {
                purchase.tags.forEach((tag) => tags.appendChild(element("span", "stage-pill", tag)));
            } else {
                tags.appendChild(element("span", "purchase-value item-empty", "Sem posição"));
            }
            position.appendChild(tags);
            head.append(number, position);

            const tiles = element("div", "purchase-dates");
            tiles.append(
                iconTile("truck", "Data de Entrega", deliveryContent(purchase)),
                iconTile("shield", "Posição do Alerta de Qualidade", purchase.quality_alert),
            );

            const balance = receiptBalance(item, purchase);
            card.append(head);
            if (balance.state === "is-surplus") {
                card.appendChild(renderStockAlert(balance));
            }
            card.append(tiles, renderReceipt(balance));
            return card;
        }

        function renderPurchaseOrders(item, purchaseOrders) {
            const content = [renderItemBlock(item)];
            if (!purchaseOrders.length) {
                content.push(purchaseMessage("Nenhuma ordem de compra encontrada para este item."));
            } else {
                content.push(...purchaseOrders.map((purchase, index) => renderPurchaseCard(item, purchase, index)));
            }
            purchaseBody.replaceChildren(...content);
        }

        function purchaseMessage(text, isError) {
            return element("p", `detail-message${isError ? " error" : ""}`, text);
        }

        function skeletonBar(width, className) {
            const bar = element("span", `skeleton-bar ${className || ""}`.trim());
            bar.style.setProperty("--w", width);
            return bar;
        }

        function purchaseSkeleton() {
            const item = element("section", "purchase-item purchase-skeleton");
            item.append(skeletonBar("60%"), skeletonBar("40%"));
            const card = element("section", "purchase-card purchase-skeleton");
            card.append(skeletonBar("30%", "purchase-skeleton-title"), skeletonBar("100%"), skeletonBar("70%"));
            return [item, card];
        }

        async function openPurchaseModal(item) {
            const token = ++purchaseToken;
            purchaseTitle.textContent = item.product_code || "Item";
            purchaseSubtitle.textContent = `Item do pedido de venda ${item.order_name}`;
            purchaseBody.replaceChildren(...purchaseSkeleton());
            purchaseModal.classList.remove("hidden");
            purchaseModal.setAttribute("aria-hidden", "false");
            purchaseModal.querySelector(".close-modal").focus({ preventScroll: true });

            const orderId = selectedRow?.dataset.orderId;
            try {
                const response = await fetch(
                    `/api/acompanhamento-pedidos/${encodeURIComponent(orderId)}/ordem-compra/${encodeURIComponent(item.product_id)}`,
                );
                const data = await response.json().catch(() => ({}));
                if (token !== purchaseToken) {
                    return;
                }
                if (!response.ok) {
                    throw new Error(data.detail || "Não foi possível carregar a ordem de compra.");
                }
                renderPurchaseOrders(item, data.purchase_orders || []);
            } catch (error) {
                if (token === purchaseToken) {
                    purchaseBody.replaceChildren(
                        purchaseMessage(error.message || "Não foi possível carregar a ordem de compra.", true),
                    );
                }
            }
        }

        function closePurchaseModal() {
            purchaseToken += 1;
            purchaseModal.classList.add("hidden");
            purchaseModal.setAttribute("aria-hidden", "true");
        }

        purchaseModal.querySelectorAll("[data-close-purchase]").forEach((button) => {
            button.addEventListener("click", closePurchaseModal);
        });
        purchaseModal.addEventListener("click", (event) => {
            if (event.target === purchaseModal) {
                closePurchaseModal();
            }
        });

        function openOrder(row) {
            if (row === selectedRow && layout.classList.contains("is-split")) {
                return;
            }

            closePurchaseModal();
            selectedRow?.classList.remove("is-selected");
            selectedRow = row;
            row.classList.add("is-selected");

            detailTitle.textContent = row.dataset.orderName;
            detailPartner.textContent = row.dataset.partner;
            detailDelivery.textContent = row.dataset.delivery ? `Entrega ${row.dataset.delivery}` : "Sem data de entrega";
            detailDelivery.className = `delivery-badge ${row.dataset.deliveryStatus}`;

            layout.classList.add("is-split");
            detail.setAttribute("aria-hidden", "false");
            loadItems(row.dataset.orderId);

            // Mantém o pedido clicado visível enquanto a lista se estreita.
            window.setTimeout(() => row.scrollIntoView({ block: "nearest", behavior: "smooth" }), 400);
        }

        function closeOrder() {
            closePurchaseModal();
            requestToken += 1;
            layout.classList.remove("is-split");
            detail.setAttribute("aria-hidden", "true");
            selectedRow?.classList.remove("is-selected");
            selectedRow?.focus({ preventScroll: true });
            selectedRow = null;
        }

        rows.forEach((row) => {
            row.addEventListener("click", () => openOrder(row));
            row.addEventListener("keydown", (event) => {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    openOrder(row);
                }
            });
        });

        detailClose.addEventListener("click", closeOrder);
        document.addEventListener("keydown", (event) => {
            if (event.key !== "Escape") {
                return;
            }
            // O Esc fecha primeiro o modal; com o modal fechado, fecha a tela da direita.
            if (!purchaseModal.classList.contains("hidden")) {
                closePurchaseModal();
            } else if (layout.classList.contains("is-split")) {
                closeOrder();
            }
        });

        applyFilters();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", initializeOrdersPage, { once: true });
    } else {
        initializeOrdersPage();
    }
}());
