"""Aplicação FastAPI para integração com Odoo."""

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from app.config import settings
from app.routers import acompanhamento_pedidos, auth, chat, index, stock_picking, models

app = FastAPI()


@app.middleware("http")
async def prevent_html_caching(request, call_next):
    """Garante que o WebView receba o HTML atual ao recarregar uma tela."""
    response = await call_next(request)

    if response.headers.get("content-type", "").startswith("text/html"):
        response.headers["Cache-Control"] = "no-store, max-age=0, must-revalidate"

    return response


# Montar arquivos estáticos
app.mount("/static", StaticFiles(directory=settings.STATIC_DIR), name="static")

@app.get("/health")
async def health():
    """Verificar saúde da aplicação."""
    return {"status": "ok"}


# Incluir routers (após /health, pois models.router tem a rota catch-all /{model})
app.include_router(auth.router)
app.include_router(index.router)
app.include_router(stock_picking.router)
app.include_router(acompanhamento_pedidos.router)
app.include_router(chat.router)
app.include_router(models.router)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=8000)
