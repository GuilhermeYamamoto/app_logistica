(function () {
    "use strict";

    // Títulos exibidos acima da tabela para cada card de resumo.
    const SECTION_TITLES = {
        todos: "TODOS OS PEDIDOS",
        atrasado: "ENTREGA HOJE OU ATRASADA",
        amanha: "ENTREGA AMANHÃ",
        "no-prazo": "PEDIDOS NO PRAZO",
    };

    function initializeOrdersPage() {
        const rows = Array.from(document.querySelectorAll(".order-row"));
        const cards = Array.from(document.querySelectorAll(".orders-dashboard .dashboard-card"));
        const sectionTitle = document.getElementById("currentSection");
        const resultCount = document.getElementById("resultCount");
        const emptyState = document.getElementById("emptyState");
        const tableWrapper = document.querySelector(".orders-table-wrapper");

        let activeFilter = "todos";

        // Mostra apenas as linhas da situação selecionada.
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

        applyFilters();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", initializeOrdersPage, { once: true });
    } else {
        initializeOrdersPage();
    }
}());
