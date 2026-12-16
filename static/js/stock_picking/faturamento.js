(function () {
    "use strict";
    // Modulo JS para o recebimento fiscal
    
    const inventory = window.AppInventory;
    if (!inventory) {
        console.error("O controlador compartilhado do inventario não foi carregado.");
        return;
    }

    const salesOrderGroups = window.AppSalesOrderGroups.create();

    inventory.configure({
        showSalesOrder: true,
        // Pickings agrupados por pedido de venda, com VALIDAR TODOS.
        onAfterRender: salesOrderGroups.render,
        getSearchGroupKey: (record) => record.pedido_venda_id,
    });
}());