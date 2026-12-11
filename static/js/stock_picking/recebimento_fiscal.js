(function () {
    "use strict";
    // Modulo JS para o recebimento fiscal
    
    const inventory = window.AppInventory;
    if (!inventory) {
        console.error("O controlador compartilhado do inventario não foi carregado.");
        return;
    }

    function enhanceCard(card, picking, context) {
        // Herda o Card base e adiciona funcionalidades específicas para o recebimento fiscal

        const validationDisabled = Number(picking.receivedQuantity) <= 0;

        // Adiciona o botão "Definir Quantidade" ao card
        const definirQtdAction = document.createElement("button");
        definirQtdAction.classList.add("main-action");
        definirQtdAction.classList.add("definir-qtd-action");
        definirQtdAction.innerHTML = AppIcons.svg("package", "action-icon-small") + 'DEFINIR QUANTIDADE';

        // Adiciona o evento de clique ao botão "Definir Quantidade"
        definirQtdAction.addEventListener("click", async () => {
            const expectedQuantity = context.main.querySelector(".expected-quantity");
            const quantityInput = context.main.querySelector(".quantity-input");

            if (!expectedQuantity || !quantityInput) {
                return;
            }

            // Extrai a quantidade esperada do texto do elemento
            const quantity = expectedQuantity.textContent.match(/[\d.,]+/)?.[0];

            // Atualiza o valor do input de quantidade e dispara os eventos de input e change
            setTimeout(() => {
                quantityInput.value = quantity;
                quantityInput.dispatchEvent(new Event("input", { bubbles: true }));
                quantityInput.dispatchEvent(new Event("change", { bubbles: true }));
            }, 100);
        });

        context.replacePrimaryActions([
            definirQtdAction,
            context.createQualityAction("main-action quality-action"),
            context.createValidationAction("main-action validation-action", validationDisabled),
        ]);
    }

    async function beforeValidate(picking) {
        if (Number(picking.receivedQuantity) > 0) {
            return true;
        }

        inventory.showToast("É necessário informar uma quantidade recebida maior que zero antes de validar.", "!");
        return false;
    }

    // Configura o módulo de inventário com a função enhanceCard e permite a edição de quantidade.
    // Em andamento: quando a quantidade recebida ultrapassa 1 unidade, o registro entra no dashboard
    // correspondente, mas continua aparecendo na lista de pendentes.
    inventory.configure({
        showSalesOrder: true,
        canEditQuantity: true,
        enhanceCard,
        beforeValidate,
        isInProgress: (picking) => !picking.validated && Number(picking.receivedQuantity) > 1,
        getStatus: (picking) => {
            if (picking.validated) {
                return { label: "CONCLUÍDO", className: "status-completed" };
            }

            if (Number(picking.receivedQuantity) > 1) {
                return { label: "EM ANDAMENTO", className: "status-progress" };
            }

            return { label: "PENDENTE", className: "status-waiting" };
        },
    });
}());