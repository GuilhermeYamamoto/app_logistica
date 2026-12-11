(function () {
    "use strict";
    // Modulo JS para o recebimento fiscal
    
    const inventory = window.AppInventory;
    if (!inventory) {
        console.error("O controlador compartilhado do inventario não foi carregado.");
        return;
    }

    inventory.configure({
        showSalesOrder: true,
        //Adicionar chamada de funções aqui
    });
}());