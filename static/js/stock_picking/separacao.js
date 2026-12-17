(function () {
    "use strict";
    // Modulo JS para a separacao
    
    const inventory = window.AppInventory;

    if (!inventory) {
        console.error("O controlador compartilhado do inventario não foi carregado.");
        return;
    }

    let selectedConferenciaPicking = null;
    let selectedReplicarPesoPicking = null;

    // Retorna true quando o picking possui a tag 29, usada pelo Odoo
    // para indicar que a separação foi conferida.
    function isConferido(picking) {
        return (picking.tagIds || []).some(
            (tagId) => Number(tagId) === 29,
        );
    }

    // Consulta novamente os pickings da etapa no FastAPI.
    // O backend consulta o Odoo e devolve também o campo
    // divergencia_peso_picking atualizado.
    async function fetchStageRecords() {
        const stageKey = document.body.dataset.stageKey;
        const response = await fetch(
            `/api/inventario/pickings/refresh/${encodeURIComponent(stageKey)}?t=${Date.now()}`,
            {
                headers: { Accept: "application/json" },
                cache: "no-store",
            },
        );
        const data = await response.json().catch(() => null);

        if (!response.ok || !Array.isArray(data?.records)) {
            throw new Error(
                data?.detail || "Não foi possível atualizar as separações.",
            );
        }

        return data.records;
    }

    // Atualiza os registros exibidos sem recarregar a página.
    // Como replaceRecords recria os cards, este método guarda quais
    // pickings estavam expandidos e reabre os mesmos após o render.
    async function refreshStageRecords() {
        const expandedRecordIds = new Set(
            Array.from(
                document.querySelectorAll(".picking-card"),
            )
                .filter((card) =>
                    card.querySelector(
                        '.picking-lines-toggle[aria-expanded="true"]',
                    ),
                )
                .map((card) => card.dataset.recordId),
        );
        const records = await fetchStageRecords();
        inventory.replaceRecords(records);

        document
            .querySelectorAll(".picking-card")
            .forEach((card) => {
                if (!expandedRecordIds.has(card.dataset.recordId)) {
                    return;
                }

                card
                    .querySelector(".picking-lines-toggle")
                    ?.click();
            });
    }

    // Abre o modal de replicação e registra qual picking será atualizado.
    // O formulário do modal possui um único listener, configurado em
    // initializeReplicarPesoModal().
    function openModalReplicarPeso(picking) {
        if (inventory.isActionInProgress()) {
            return;
        }

        selectedReplicarPesoPicking = picking;
        const pesoInput = document
            .getElementById("replicarPesoModal")
            ?.querySelector("#pesoPacotes");
        const pickingInfo = document.getElementById("replicarPesoPickingInfo");

        if (pesoInput) {
            pesoInput.value = "";
        }

        if (pickingInfo) {
            pickingInfo.textContent = `PV ${picking?.pv || picking?.reference || "-"}`;
        }

        window.AppUI.openModal("replicarPesoModal");
    }

    // Envia o peso informado para o wizard do Odoo, aguarda a atualização
    // e sincroniza novamente os registros exibidos na etapa.
    async function submitReplicarPeso(event) {
        event.preventDefault();

        if (inventory.isActionInProgress()) {
            return;
        }

        const picking = selectedReplicarPesoPicking;
        const modal = document.getElementById("replicarPesoModal");
        const pesoPacotes = modal?.querySelector("#pesoPacotes")?.value;

        if (!picking || pesoPacotes === undefined) {
            return;
        }

        const confirmed = await window.AppUI.confirmAction({
            kicker: "ALTERAÇÃO DE PESO",
            title: "REPLICAR PESO",
            text: `Deseja replicar o peso de ${pesoPacotes} kg para os pacotes do picking ${picking.pv}?`,
            confirmLabel: "REPLICAR PESO",
        });
        if (!confirmed) {
            return;
        }

        try {
            await inventory.runAction(async () => {
                const response = await fetch(
                    "/api/replicar-peso", {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                            picking_id: picking.id,
                            peso: pesoPacotes,
                        }),
                    },
                );
                const data = await response.json().catch(() => ({}));

                if (!response.ok) {
                    throw new Error(
                        data.detail || "Não foi possível replicar o peso.",
                    );
                }

                window.AppUI.closeModal("replicarPesoModal");
                await refreshStageRecords();
                inventory.showToast("Peso replicado com sucesso!", "✓");
            });
        } catch (error) {
            console.error("Erro ao replicar peso:", error);
            inventory.showToast(
                error.message || "Erro ao replicar peso. Tente novamente.",
                "✗",
            );
        } finally {
            selectedReplicarPesoPicking = null;
        }
    }

    // Registra uma única vez o submit do modal global de replicação.
    function initializeReplicarPesoModal() {
        document
            .getElementById("inputPesoForm")
            ?.addEventListener(
                "submit",
                submitReplicarPeso,
            );
    }

    initializeReplicarPesoModal();

    // Abre o modal de confirmação para a ação "Conferir Separação".
    // O picking fica armazenado temporariamente até o usuário confirmar
    // ou cancelar a operação.
    function openConferenciaSeparacaoModal(picking) {
        if (inventory.isActionInProgress()) {
            return;
        }

        selectedConferenciaPicking = picking;

        const confirmationText = document.getElementById(
            "conferenciaSeparacaoText",
        );
        if (confirmationText) {
            confirmationText.textContent =
                `Deseja realmente solicitar a conferência do picking ${picking.pv}?`;
        }

        window.AppUI.openModal("conferenciaSeparacaoModal");
    }

    // Envia a solicitação ao FastAPI somente depois da confirmação.
    // runAction aplica o carregamento global e impede ações concorrentes.
    async function confirmConferenciaSeparacao() {
        const picking = selectedConferenciaPicking;
        const button = document.getElementById(
            "confirmConferenciaSeparacao",
        );

        if (!picking || inventory.isActionInProgress()) {
            return;
        }

        const originalText = button?.textContent;
        if (button) {
            button.disabled = true;
            button.textContent = "CONFIRMANDO...";
        }

        try {
            await inventory.runAction(async () => {
                const response = await fetch(
                    `/api/inventario/pickings/${picking.id}/conferir-separacao`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ picking_id: picking.id }),
                    },
                );

                const data = await response.json().catch(() => ({}));

                if (!response.ok) {
                    throw new Error(
                        data.detail ||
                        "Não foi possível conferir a separação.",
                    );
                }

                window.AppUI.closeModal("conferenciaSeparacaoModal");
                await refreshStageRecords();
                inventory.showToast(
                    `Solicitada Conferência do picking ${picking.pv} com sucesso!`,
                );
            });
        } catch (error) {
            console.error("Erro ao conferir separação:", error);
            inventory.showToast(
                error.message ||
                "Não foi possível solicitar a conferência da separação.",
                "!",
            );
        } finally {
            if (button) {
                button.disabled = false;
                button.textContent = originalText;
            }
            selectedConferenciaPicking = null;
        }
    }

    // Registra uma única vez o botão de confirmação do modal.
    // O modal é compartilhado por todos os cards da etapa.
    function initializeConferenciaSeparacaoModal() {
            document
                .getElementById("confirmConferenciaSeparacao")
                ?.addEventListener(
                    "click",
                    confirmConferenciaSeparacao,
                );
    }

    initializeConferenciaSeparacaoModal();
    
   function hasTag(record, tagId) {
       const tagIds = Array.isArray(record?.tagIds)
           ? record.tagIds
           : Array.isArray(record?.tag_ids)
               ? record.tag_ids
               : [];

       return tagIds.some((id) => Number(id) === Number(tagId));
   }

   function hasMoveLineValue(picking) {
       return Array.isArray(picking?.move_lines) && picking.move_lines.reduce((total, line) => {
           return total + (Number(line?.peso || 0));
       }, 0) > 0;
   }

   function isStockPending(picking) {
       return hasTag(picking, 29) && hasTag(picking, 37);
   }

   // Personaliza o card padrão do inventário para a etapa de separação.
   // Aqui são criados os campos, botões, linhas de embalagem e eventos
   // específicos desta etapa.
   function enhanceCard(card, picking, context) {
       const correctionRequested = hasTag(picking, 34);
       const stockPending = isStockPending(picking);

       if (correctionRequested) {
           card.classList.add("correction-requested");
       } else {
           card.classList.remove("correction-requested");
       }

       if (stockPending) {
           card.classList.add("stock-pending");
       } else {
           card.classList.remove("stock-pending");
       }

       window.AppTarja.set(
           card,
           correctionRequested ? "correction" : stockPending ? "estoque" : null,
       );

       // Linhas do picking
       const moveLines = picking.move_lines || [];
       const conferido = isConferido(picking);
       const pesoDivergente = Boolean(picking.divergencia_peso_picking);
       const pesoConferido = !pesoDivergente;

        // O card base cria ações padrão automaticamente. Nesta etapa,
        // pickings pendentes exibem suas ações operacionais nas ações
        // secundárias; pickings conferidos exibem somente "Concluído".
        const primaryActions = [];
        if (conferido) {
            primaryActions.push(
                context.createValidationAction(),
            );
        }
        context.replacePrimaryActions(primaryActions);
       
        // Quantidade total de embalagens
        const qtdEmbalagens = moveLines.length;

        const quantityInput = context.main.querySelector(".quantity-input")
        
        // Soma o qty_done de todas as move lines e atualiza o campo
        // de quantidade exibido no cabeçalho do card.
        function atualizarQuantidadeRecebida() {
            const total = moveLines.reduce((total, line) => {
                return total + (Number(line.qty_done) || 0);
            }, 0);

            quantityInput.value = total;
        }

        // ***** Troca o campo Fornecedor por SO-Cliente *****
        const clientInfo = context.main.querySelector(".client-info");
    
        const label = clientInfo.querySelector("strong");
        const value = clientInfo.querySelector("h3");

        if (label) {
            label.textContent = "Pedido de Venda / Cliente";
        }

        if (value) {
            value.textContent = picking.pedido_venda_name + ' / ' + picking.cliente;
        }

        // ***** Adiciona a linha da embalagem, logo após o produto *****

        const embalagemInfoRow = document.createElement("div");
        embalagemInfoRow.className = "secondary-info-row";

        // ***** Campo Embalagem do Picking *****
        const embalagemBox = document.createElement("div");
        embalagemBox.className = "secondary-info-box-1 embalagem-box";

        const embalagemLabel = document.createElement("div");
        embalagemLabel.className = "secondary-info-label";

        const embalagemStyle = document.createElement("strong");
        embalagemStyle.textContent = "Embalagem";

        embalagemLabel.appendChild(embalagemStyle);

        const embalagemValue = document.createElement("div");
        embalagemValue.className = "secondary-info-value";
        // Linhas ainda sem embalagem de destino mostram a de origem.
        const embalagens = [...new Set(
            moveLines
                .map((line) => line.result_package_id?.[1] || line.package_id?.[1])
                .filter(Boolean),
        )];
        embalagemValue.textContent = embalagens.length > 0
            ? embalagens.join(", ")
            : "Não definido";
        embalagemBox.appendChild(embalagemLabel);
        embalagemBox.appendChild(embalagemValue);

        embalagemInfoRow.appendChild(embalagemBox);

        // Adiciona a linha da embalagem ao card
        context.main.appendChild(embalagemInfoRow);

        // ***** Adiciona segunda linha de informações do picking *****
    
        const secondaryInfoRow = document.createElement("div");
        secondaryInfoRow.className = "secondary-info-row";

        // *** Campo Quantidade Total Embalagens Picking ***
        const qtdEmbalagensBox = document.createElement("div");
        qtdEmbalagensBox.className = "secondary-info-box-1";

        const qtdEmbalagensLabel = document.createElement("div");

        const qtdEmbalagensStyle = document.createElement("strong");
        qtdEmbalagensStyle.className = "qtd-embalagens-label";
        qtdEmbalagensStyle.textContent = "Quantidade Total Embalagens";

        qtdEmbalagensLabel.appendChild(qtdEmbalagensStyle);

        const qtdEmbalagensValue = document.createElement("div");
        qtdEmbalagensValue.className = "secondary-info-value";
        qtdEmbalagensValue.textContent = qtdEmbalagens;

        qtdEmbalagensBox.appendChild(qtdEmbalagensLabel);
        qtdEmbalagensBox.appendChild(qtdEmbalagensValue);

        // *** Campo Peso Total Picking ***
        const pesoTotalBox = document.createElement("div");
        pesoTotalBox.className = "secondary-info-box-3";
        
        const pesoTotalLabel = document.createElement("div");
        pesoTotalLabel.className = "secondary-info-label";
        
        const pesoTotalStyle = document.createElement("strong");
        pesoTotalStyle.textContent = "Peso Total Picking (Kg)";
        
        pesoTotalLabel.appendChild(pesoTotalStyle);

        const pesoTotalValue = document.createElement("div");
        pesoTotalValue.className = "secondary-info-value";
        pesoTotalValue.textContent = 0;

        pesoTotalBox.appendChild(pesoTotalLabel);
        pesoTotalBox.appendChild(pesoTotalValue);

        // Adiciona os dois na mesma linha
        secondaryInfoRow.appendChild(qtdEmbalagensBox);
        secondaryInfoRow.appendChild(pesoTotalBox);

        // Adiciona a segunda linha ao card
        context.main.appendChild(secondaryInfoRow);

        // ***** Adiciona terceira linha de informações do picking *****
    
        const tertiaryInfoRow = document.createElement("div");
        tertiaryInfoRow.className = "secondary-info-row";

        // ***** Campo tipo de pacote do Picking *****
        const tipoEmbalagemBox = document.createElement("div");
        tipoEmbalagemBox.className = "secondary-info-box-1 tipo-embalagem-box";

        const tipoEmbalagemLabel = document.createElement("div");
        tipoEmbalagemLabel.className = "secondary-info-label";

        const tipoEmbalagemStyle = document.createElement("strong");
        tipoEmbalagemStyle.textContent = "Tipo do Pacote";

        tipoEmbalagemLabel.appendChild(tipoEmbalagemStyle);

        const tipoEmbalagemValue = document.createElement("div");
        tipoEmbalagemValue.className = "secondary-info-value";
        const tiposPacote = [...new Set(
            moveLines
                .map((line) => line.package_type_id?.[1])
                .filter(Boolean),
        )];
        const tipoPacote = tiposPacote.length > 0
            ? tiposPacote.join(", ")
            : "Não definido";
        tipoEmbalagemValue.textContent = tipoPacote;
        tipoEmbalagemBox.appendChild(tipoEmbalagemLabel);
        tipoEmbalagemBox.appendChild(tipoEmbalagemValue);

        tertiaryInfoRow.appendChild(tipoEmbalagemBox);

        // ***** Campo Peso Divergente do Picking *****
        const pesoDivergenteBool = document.createElement("div");
        pesoDivergenteBool.className = "secondary-info-box-3";

        const pesoDivergenteLabel = document.createElement("div");
        pesoDivergenteLabel.className = "secondary-info-label";

        const pesoDivergenteStyle = document.createElement("strong");
        pesoDivergenteStyle.textContent = "Peso Divergente";

        pesoDivergenteLabel.appendChild(pesoDivergenteStyle);

        const pesoDivergenteValue = document.createElement("div");
        pesoDivergenteValue.className = "secondary-info-value";
        const isPesoDivergente = picking.divergencia_peso_picking ? "Sim" : "Não";
        pesoDivergenteValue.textContent = isPesoDivergente;
        pesoDivergenteBool.appendChild(pesoDivergenteLabel);
        pesoDivergenteBool.appendChild(pesoDivergenteValue);

        tertiaryInfoRow.appendChild(pesoDivergenteBool);

        // Adiciona a terceira linha ao card
        context.main.appendChild(tertiaryInfoRow);

        // **********************************
        // ***** Botões de ação do card *****
        // **********************************
        
        // Todas as ações secundárias ficam disponíveis somente enquanto o
        // picking está pendente. Depois da conferência, resta apenas validar.
        if (!conferido) {
            // *** Adiciona Botão "Adicionar Peso Pacotes" ao card ***
            const addPesoPacotes = document.createElement("button");

            addPesoPacotes.type = "button";
            addPesoPacotes.classList.add(
                "secondary-action",
                "package-action",
                "full-width-action",
            );
            addPesoPacotes.innerHTML =
                AppIcons.svg("layers", "action-icon-small") + 'REPLICAR PESO DOS PACOTES';

            context.addSecondaryAction(addPesoPacotes);

            // Abre o modal para informar um peso que será replicado nas linhas.
            addPesoPacotes.addEventListener(
                "click",
                () => openModalReplicarPeso(picking),
            );

            // O botão só é exibido quando o campo calculado pelo Odoo
            // indica que existe divergência de peso neste picking.
            if (pesoDivergente) {
                const corrigirPesoDivergente = document.createElement("button");

                corrigirPesoDivergente.type = "button";
                corrigirPesoDivergente.classList.add(
                    "secondary-action",
                    "correction-action",
                );
                corrigirPesoDivergente.innerHTML =
                    AppIcons.svg("tool", "action-icon-small") + 'SOLICITAR CORREÇÃO DE PESO';

                context.addSecondaryAction(corrigirPesoDivergente);

                // Abre no Odoo a solicitação de correção do peso divergente.
                corrigirPesoDivergente.addEventListener(
                    "click",
                    async () => {
                        const confirmed = await window.AppUI.confirmAction({
                            kicker: "CORREÇÃO DE PESO",
                            title: "CORRIGIR PESO DIVERGENTE",
                            text: `Deseja solicitar a correção do peso divergente do picking ${picking.pv}?`,
                            confirmLabel: "CORRIGIR PESO",
                        });
                        if (!confirmed) {
                            return;
                        }

                        try {
                            await inventory.runAction(async () => {
                                const response = await fetch(
                                    `/api/inventario/pickings/${picking.id}/corrigir-peso-divergente`,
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
                                        "Não foi possível abrir a solicitação de correção.",
                                    );
                                }

                               const card = corrigirPesoDivergente.closest(".picking-card");
                               if (card) {
                                   card.classList.add("correction-requested");
                                   card.dataset.correctionRequested = "true";
                                   window.AppTarja.set(card, "correction");
                               }

                               picking.correcao_peso_solicitada = true;
                               picking.correcaoPesoSolicitada = true;
                               picking.peso_correcao_solicitada = true;

                               inventory.showToast(
                                   `Solicitada Correção de peso do picking ${picking.pv} com sucesso!`,
                               );
                           });
                        } catch (error) {
                            console.error(
                                "Erro ao solicitar correcao de peso:",
                                error,
                            );
                            inventory.showToast(
                                error.message ||
                                "Não foi possível solicitar a correção do peso do produto.",
                                "!",
                            );
                        }
                    },
                );
            }

            // Nos pickings pendentes, qualidade e impressão compartilham
            // a mesma linha de ações.
            context.addSecondaryAction(
                context.createQualityAction(
                    "secondary-action quality-action",
                ),
            );

            // *** Adiciona Botão "Imprimir Etiqueta Embalagens" ao card ***
            const imprimirEtqPacotes = document.createElement("button");

            imprimirEtqPacotes.type = "button";
            imprimirEtqPacotes.classList.add(
                "secondary-action",
                "print-action",
            );
            imprimirEtqPacotes.disabled = !pesoConferido;
            if (!pesoConferido) {
                imprimirEtqPacotes.title =
                    "Preencha e corrija o peso antes de imprimir.";
            }
            imprimirEtqPacotes.innerHTML =
                AppIcons.svg("print", "action-icon-small") + 'IMPRIMIR ETIQUETA';
            // Solicita a impressão das etiquetas das embalagens deste picking.
            imprimirEtqPacotes.addEventListener(
                "click",
                () => printLabel(picking, imprimirEtqPacotes),
            );

            context.addSecondaryAction(imprimirEtqPacotes);

            const conferirSeparacao = document.createElement("button");

            conferirSeparacao.type = "button";
            conferirSeparacao.classList.add(
                "secondary-action",
                "conference-action",
            );
            const etiquetaImpressa = inventory.hasPrintedLabel(picking.id);

            conferirSeparacao.disabled = !pesoConferido || !etiquetaImpressa;

            if (!pesoConferido) {
                conferirSeparacao.title =
                    "Preencha e corrija o peso antes de conferir.";
            } else if (!etiquetaImpressa) {
                conferirSeparacao.title =
                    "Imprima a etiqueta antes de solicitar a conferência.";
            }
            conferirSeparacao.innerHTML =
                AppIcons.svg("check", "action-icon-small") + 'SOLICITAR CONFERÊNCIA';

            context.addSecondaryAction(conferirSeparacao);

            // Abre a confirmação; a requisição só é enviada pelo botão
            // "CONFIRMAR" do modal.
            conferirSeparacao.addEventListener(
                "click",
                () => openConferenciaSeparacaoModal(picking),
            );
       }

       function atualizarPesoTotal() {
           const total = moveLines.reduce((total, line) => {
               return total + (Number(line.peso) || 0);
           }, 0);

           pesoTotalValue.textContent = total.toFixed(2);
       }

       function formatProductIdValue(value) {
           if (value === null || value === undefined || value === "") {
               return "Produto não informado";
           }

           if (Array.isArray(value)) {
               if (value.length > 1 && value[1]) {
                   return String(value[1]);
               }
               if (value.length > 0 && value[0] !== null && value[0] !== undefined) {
                   return String(value[0]);
               }
               return "Produto não informado";
           }

           if (typeof value === "object") {
               if (value.name) {
                   return String(value.name);
               }
               if (value.code) {
                   return String(value.code);
               }
               if (value.id !== null && value.id !== undefined) {
                   return String(value.id);
               }
               return "Produto não informado";
           }

           return String(value);
       }

       function openPickingDetailsModal(pickingTarget) {
           const rowsContainer = document.getElementById("pickingDetailsRows");
           const title = document.getElementById("pickingDetailsTitle");
           const productIdEl = document.getElementById("pickingDetailsProductId");
           const subtitle = document.getElementById("pickingDetailsSubtitle");
           const totalQty = document.getElementById("pickingDetailsTotalQty");
           const totalWeight = document.getElementById("pickingDetailsTotalWeight");
           const lotCount = document.getElementById("pickingDetailsLotCount");

           if (!rowsContainer || !title || !productIdEl || !subtitle || !totalQty || !totalWeight || !lotCount) {
               return;
           }

           const targetMoveLines = pickingTarget.move_lines || [];
           const targetProductId = pickingTarget.product_id || targetMoveLines.find((line) => line?.product_id)?.product_id || null;
           const totalEmbalagens = targetMoveLines.length;
           const totalPeso = targetMoveLines.reduce(
               (sum, line) => sum + (Number(line.peso) || 0),
               0,
           );
           const uniqueLots = new Set(
               targetMoveLines
                   .map((line) => line.lot_id ? String(line.lot_id[1] || "") : "")
                   .filter(Boolean),
           );

           title.textContent = `PV ${pickingTarget.pv || pickingTarget.reference || "-"}`;
           productIdEl.textContent = `${formatProductIdValue(targetProductId)}`;
           subtitle.textContent = `Pedido de venda: ${pickingTarget.pedido_venda_name || "Não informado"}`;
           totalQty.textContent = String(totalEmbalagens);
           totalWeight.textContent = `${totalPeso.toFixed(2)} kg`;
           lotCount.textContent = String(uniqueLots.size);
           rowsContainer.innerHTML = "";

           if (targetMoveLines.length === 0) {
               rowsContainer.innerHTML = '<div class="picking-detail-empty">Nenhuma linha encontrada.</div>';
               window.AppUI.openModal("pickingDetailsModal");
               return;
           }

           targetMoveLines.forEach((line) => {
               const row = document.createElement("div");
               row.className = "picking-detail-row";

               const quantity = Number(line.qty_done) || 0;
               const peso = Number(line.peso) || 0;
               const productUom = Array.isArray(line.product_uom_id)
                   ? (line.product_uom_id[1] || "UN")
                   : (line.product_uom || line.uom || "UN");
               const lot = line.lot_id ? line.lot_id[1] : "Não definido";

               row.innerHTML = `
                   <div class="picking-detail-field quantity-field">
                       <input
                           class="detail-quantity-input"
                           type="number"
                           value="${quantity}"
                           step="0.01"
                           min="0"
                       >
                       <span class="detail-unit">${productUom}</span>
                   </div>
                   <div class="picking-detail-field weight-field">
                       <input
                           class="detail-peso-input"
                           type="number"
                           value="${peso}"
                           step="0.01"
                           min="0"
                       >
                       <span class="detail-unit">Kg</span>
                   </div>
                   <div class="picking-detail-lot">${lot}</div>
               `;

               const qtyInput = row.querySelector(".detail-quantity-input");
               const pesoInput = row.querySelector(".detail-peso-input");

               qtyInput.addEventListener("change", () => {
                   inventory.updateReceivedQuantity(pickingTarget, qtyInput, line.id);
                   line.qty_done = Number(qtyInput.value) || 0;
                   atualizarQuantidadeRecebida();
               });

               pesoInput.addEventListener("input", () => {
                   line.peso = Number(pesoInput.value) || 0;
               });

               pesoInput.addEventListener("change", () => {
                   updatePesoValue(pickingTarget, pesoInput, line.id);
               });

               rowsContainer.appendChild(row);
           });

           window.AppUI.openModal("pickingDetailsModal");
       }

       const detailsHint = document.createElement("button");
       detailsHint.type = "button";
       detailsHint.className = "picking-details-hint";
       detailsHint.innerHTML = AppIcons.svg("eye") + 'VER DETALHES';
       detailsHint.setAttribute("aria-label", `Abrir detalhes do picking ${picking.pv || picking.reference || "-"}`);

       detailsHint.addEventListener("click", (event) => {
           if (window.AppTarja.isLocked(card)) {
               return;
           }
           event.stopPropagation();
           openPickingDetailsModal(picking);
       });

       card.appendChild(detailsHint);

       if (stockPending) {
           card.querySelectorAll("button").forEach((button) => {
               button.disabled = true;
               button.setAttribute("aria-disabled", "true");
               button.title = "Estoque pendente.";
           });
       }

       card.setAttribute("tabindex", "0");
       card.setAttribute("role", "button");
       card.setAttribute("aria-label", `Abrir detalhes do picking ${picking.pv || picking.reference || "-"}`);

       card.addEventListener("keydown", (event) => {
           if (window.AppTarja.isLocked(card)) {
               return;
           }
           if (event.key === "Enter" || event.key === " ") {
               event.preventDefault();
               openPickingDetailsModal(picking);
           }
       });

       card.addEventListener("click", (event) => {
           if (window.AppTarja.isLocked(card)) {
               return;
           }
           if (
               event.target.closest("button") ||
               event.target.closest("input") ||
               event.target.closest("select") ||
               event.target.closest("textarea") ||
               event.target.closest("a")
           ) {
               return;
           }

           openPickingDetailsModal(picking);
       });

        // Solicita ao FastAPI os dados da etiqueta e, em seguida,
        // envia esses dados para a impressora IoT.
        async function printLabel(picking, button = null) {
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

                    const iotResponse = await fetch(data.iot_url, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(data.payload),
                    });
                    if (!iotResponse.ok) {
                        const body = await iotResponse.json().catch(() => iotResponse.statusText);
                        throw new Error(`Erro IoT: ${iotResponse.status} - ${JSON.stringify(body)}`);
                    }

                    // Registra a impressão somente após a resposta IoT ser bem-sucedida.
                    inventory.markLabelPrinted(picking.id);

                    // Libera a conferência respeitando a trava de divergência já existente.
                    const conferirSeparacao = card.querySelector(".conference-action");

                    if (conferirSeparacao) {
                        conferirSeparacao.disabled = !pesoConferido;

                        if (!pesoConferido) {
                            conferirSeparacao.title =
                                "Preencha e corrija o peso antes de conferir.";
                        } else {
                            conferirSeparacao.title = "";
                        }
                    }

                    inventory.showToast(`ETIQUETA DO ${picking.pv} ENVIADA PARA IMPRESSÃO`);
                });
            } catch (error) {
                console.error("Erro ao imprimir etiqueta:", error);
                inventory.showToast(error.message || "Não foi possível imprimir a etiqueta.", "!");
            }
        }
        
        // Persiste o peso de uma move line no Odoo.
        // runAction exibe o carregamento global durante o POST e durante
        // a consulta seguinte que atualiza o campo de divergência.
        async function updatePesoValue(picking, input, lineId = null) {
            const value = Number(input.value);

            try {
                await inventory.runAction(async () => {
                    const response = await fetch("/api/peso-value", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            picking_id: picking.id,
                            move_line_id: lineId,
                            peso_value: value,
                        }),
                    });

                    const data = await response.json().catch(() => ({}));

                    if (!response.ok) {
                        throw new Error(
                            data.detail || "Erro ao atualizar peso."
                        );
                    }

                    // Atualiza os registros com os dados mais recentes do servidor.
                    await refreshStageRecords();

                    // Recupera o picking atualizado após o refresh.
                    const updatedRecords = inventory.getRecords
                        ? inventory.getRecords()
                        : [];

                    const updatedPicking = updatedRecords.find(
                        (record) => Number(record.id) === Number(picking.id)
                    );

                    // Atualiza o conteúdo do modal sem exigir que o usuário
                    // feche e abra novamente.
                    if (updatedPicking) {
                        openPickingDetailsModal(updatedPicking);
                    }

                    inventory.showToast("Peso atualizado.");
                });
            } catch (error) {
                console.error("Erro ao atualizar peso:", error);

                inventory.showToast(
                    error.message || "Erro ao atualizar peso.",
                    "!"
                );
            }
        }

        atualizarPesoTotal();
   }

    // Pickings com pendência ficam fora do VALIDAR TODOS.
    function getValidationBlockReason(picking) {
        if (hasTag(picking, 34)) {
            return "com correção de peso solicitada";
        }

        if (isStockPending(picking)) {
            return "com estoque pendente";
        }

        return window.AppSalesOrderGroups.getValidationBlockReason(picking);
    }

    // Agrupa os conferidos por pedido de venda, com VALIDAR TODOS.
    const salesOrderGroups = window.AppSalesOrderGroups.create({
        includesRecord: isConferido,
        getBlockReason: getValidationBlockReason,
        afterValidation: refreshStageRecords,
    });

    // Registra as regras específicas da etapa no controlador compartilhado.
    // O base.js continua responsável pelo estado, filtros e renderização;
    // este arquivo apenas informa como a separação deve se comportar.
    inventory.configure({
        enhanceCard,
        // Só o dashboard de conferidos é agrupado. Um picking conferido não
        // aparece nos outros dashboards, então basta olhar os registros.
        onAfterRender: (visibleRecords) => {
            if (visibleRecords.length && visibleRecords.every(isConferido)) {
                salesOrderGroups.render(visibleRecords);
            }
        },
        // Textos exibidos conforme o filtro selecionado no dashboard.
        getSectionTitle: (filter) => {
            if (filter === "andamento") {
                return "PICKINGS EM ANDAMENTO";
            }

            if (filter === "conferidos") {
                return "PICKINGS CONFERIDOS";
            }

            return "PICKINGS PENDENTES";
        },
        // Converte o estado do picking em texto e classe visual do status.
        getStatus: (picking) => {
            if (isConferido(picking)) {
                return { label: "CONFERIDO", className: "status-progress" };
            }

            if (hasMoveLineValue(picking)) {
                return { label: "EM ANDAMENTO", className: "status-progress" };
            }

            return { label: "PENDENTE", className: "status-waiting" };
        },
        // Define quais registros entram na seção "em andamento".
        isInProgress: (picking) => !isConferido(picking) && hasMoveLineValue(picking),
        isConferido,
        // Define quais registros permanecem na seção de pendentes.
        isPending: (picking) =>
            !picking.validated &&
            !isConferido(picking) &&
            !hasMoveLineValue(picking),
        // O botão "Concluído" já usa o validationModal compartilhado do
        // base.js. Estas opções apenas personalizam o texto da confirmação.
        validationText: (picking) =>
            `Deseja realmente concluir o picking ${picking.pv}?`,
        validationSuccessMessage: () =>
            "SEPARAÇÃO CONCLUÍDA COM SUCESSO",
        // Define o comportamento do pull-to-refresh desta etapa.
        // Ele reutiliza a mesma consulta usada após salvar um peso.
        refreshRecords: async ({ replaceRecords, showToast }) => {
            const records = await fetchStageRecords();
            replaceRecords(records);
            showToast("SEPARAÇÕES ATUALIZADAS");
        },
    })
}());