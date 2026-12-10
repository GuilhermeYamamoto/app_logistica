"""Router de inventário."""

import xmlrpc.client
from typing import Any, Dict

from fastapi import APIRouter, Depends, HTTPException, Request, status, Body
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.templating import Jinja2Templates

from app.config import settings, static_asset_version
from app.core.auth import OdooClient, OdooCredentials
from app.core.security import get_odoo_client, get_odoo_credentials
from app.services.inventory_service import InventoryService
from app.services.inventory_beneficiamento_service import InventoryBeneficiamentoService
from app.services.followup_service import FollowupService
from app.models.schemas import (
    BarcodeScan,
    QualityAlert,
    ReceivedQuantity,
    SavePickingPhotos,
    MissingMaterialHelpdesk,
)

router = APIRouter(tags=["inventario"])
templates = Jinja2Templates(directory=settings.TEMPLATES_DIR)


templates.env.globals["static_asset_version"] = static_asset_version


# Lista das etapas disponíveis no fluxo de inventário.
# As informações de cada etapa são definidas no InventoryService.
INVENTORY_STAGES = InventoryService.get_inventory_stages()

# Cria um índice das etapas utilizando a chave como identificador,
# facilitando a localização de uma etapa através da URL.
STAGES_BY_KEY = {stage["key"]: stage for stage in INVENTORY_STAGES}


# Valida a chave recebida pela URL e retorna a configuração
# correspondente à etapa solicitada.

def get_stage(stage_key: str) -> Dict[str, Any]:
    """Valida e retorna a etapa solicitada."""
    stage = STAGES_BY_KEY.get(stage_key)
    if stage is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Etapa de inventário não disponível.")
    return stage


# Etapas que não usam o InventoryService padrão (stock.picking).
# O beneficiamento lê o modelo "beneficiamento" do Odoo.
STAGE_SERVICES = {
    "beneficiamento": InventoryBeneficiamentoService,
}


def list_stage_records(client: OdooClient, stage: Dict[str, Any]) -> Dict[str, Any]:
    """Lista os registros da etapa usando o service correspondente a ela."""
    service = STAGE_SERVICES.get(stage["key"], InventoryService)
    records = service.list_stage_records(client, stage["picking_type_id"])
    # A etapa de empacotamento também reúne os registros prontos para impressão.
    if stage["key"] == "empacotamento":
        ready_records = InventoryService.list_stage_records(
            client,
            InventoryService.READY_TO_PRINT_STAGE_ID,
        )
        records["records"].extend(ready_records["records"])
    return records



####################################
#  PÁGINA PRINCIPAL DO INVENTÁRIO
####################################
#
#  Exibe a página inicial do módulo de inventário.
#
#  A lista de etapas disponíveis é enviada para o template,
#  permitindo que o usuário selecione a etapa desejada.
#
####################################

@router.get("/inventario", response_class=HTMLResponse)
async def inventory_page(request: Request, credentials: OdooCredentials = Depends(get_odoo_credentials)):
    """Retorna página principal de inventário."""
    return templates.TemplateResponse(request=request, name="stock_picking/inventario.html", context={"stages": INVENTORY_STAGES})



####################################
#  PÁGINA DE UMA ETAPA DO INVENTÁRIO
####################################
#
#  Exibe a página correspondente à etapa informada na URL.
#
#  O stage_key identifica a etapa e é utilizado para obter sua
#  configuração. A configuração define o tipo de picking utilizado
#  no Odoo e o template HTML que deverá ser carregado.
#
#  Antes de renderizar a página, os registros da etapa são consultados
#  no InventoryService.
#
####################################

@router.get("/inventario/{stage_key}", response_class=HTMLResponse)
async def stage_page(
    request: Request,
    stage_key: str,
    client: OdooClient = Depends(get_odoo_client),
):
    """
    Retorna página de uma etapa de inventário.
    -> A página vem do services > inventory_service.py, em que o método get_inventory_stages() retorna as etapas disponíveis, sendo "template" a chave que define o template html.
    """
    stage = get_stage(stage_key)
    records = list_stage_records(client, stage)
    return templates.TemplateResponse(request=request, name=stage["template"], context={"stage": stage, "records": records})

# FILTROS DA BUSCA DO INVENTÁRIO

@router.get("/api/inventario/buscar/{stage_key}")
def buscar_registros_inventario(
    stage_key: str,
    campo: str,
    termo: str,
    client: OdooClient = Depends(get_odoo_client),
):
    """
    Filtra os registros de uma etapa do inventário pelo campo selecionado.
    Os registros são obtidos pelo InventoryService e filtrados no backend.
    """

    stage = get_stage(stage_key)

    termo = (termo or "").strip().casefold()

    if not termo:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Informe um termo para realizar a busca.",
        )

    campos_permitidos = {
        "nota_fiscal",
        "fornecedor",
        "pedido_compra",
        "pedido_venda",
        "cliente",
        "codigo_produto",
    }

    if campo not in campos_permitidos:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Campo de busca inválido.",
        )

    # Obtém os registros da etapa selecionada (inclui os prontos
    # para impressão no empacotamento).
    resultado = list_stage_records(client, stage)

    def corresponde(registro):
        if campo == "nota_fiscal":
            valor = registro.get("nf_number")

        elif campo == "fornecedor" and registro.get("supplier"):
            # Beneficiamento: fornecedor da subcontratação.
            valor = registro.get("supplier")

        elif campo == "fornecedor":
            # Exemplo: "PO2392 - BELENUS" -> "BELENUS"
            pedido_compra = str(
                registro.get("client") or ""
            )

            partes = pedido_compra.split(" - ", 1)

            valor = (
                partes[1]
                if len(partes) > 1
                else pedido_compra
            )

        elif campo == "pedido_compra":
            # Exemplo: "PO2392 - BELENUS" -> "PO2392"
            pedido_compra = str(
                registro.get("client") or ""
            )

            partes = pedido_compra.split(" - ", 1)

            valor = (
                partes[0]
                if len(partes) > 1
                else pedido_compra
            )

        elif campo == "pedido_venda":
            valor = registro.get("pedido_venda_name")

        elif campo == "codigo_produto":
            # O nome do produto vem do Odoo com o código interno,
            # exemplo: "[ABC123] PARAFUSO SEXTAVADO".
            valor = registro.get("product")

        else:  # cliente
            valor = (
                registro.get("cliente")
                or registro.get("partner")
            )

        return termo in str(valor or "").casefold()

    registros_filtrados = [
        registro
        for registro in resultado["records"]
        if corresponde(registro)
    ]

    return {
        **resultado,
        "records": registros_filtrados,
        "total": len(registros_filtrados),
    }

####################################
#  IMPRESSÃO DA ETIQUETA
####################################
#
#  Solicita a impressão da etiqueta de um recebimento.
#
#  O picking_id identifica o recebimento no Odoo. A operação de
#  impressão é delegada ao InventoryService, que realiza a comunicação
#  necessária com o Odoo e o dispositivo de impressão.
#
####################################

@router.post("/api/inventario/{picking_id}/imprimir-etiqueta")
async def imprimir_etiqueta(picking_id: int, client=Depends(get_odoo_client)):
    return await InventoryService.print_report(client, picking_id)


@router.post("/api/inventario/imprimir-pacote")
def imprimir_pacote(data: Dict[str, Any] = Body(...), client=Depends(get_odoo_client)):
    package_id = data.get("package_id")
    if not isinstance(package_id, int) or package_id <= 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Identificador de pacote inválido.",
        )
    return InventoryService.print_report_empacotamento(client, package_id)



####################################
#  VALIDAÇÃO DO PICKING
####################################
#
#  Valida um picking de recebimento no Odoo.
#
#  O picking_id identifica o picking que será validado. A execução
#  da validação é realizada pelo InventoryService.
#
####################################

@router.post("/api/inventario/pickings/{picking_id}/validar")
async def button_validate(picking_id: int,client=Depends(get_odoo_client)):
    """
    Valida pickins em qualquer etapa do inventario.
    """
    return InventoryService.button_validate(client, picking_id)

@router.post("/api/inventario/pedidos-venda/{pedido_venda_id}/validar")
async def button_validate_sales_order(
    pedido_venda_id: int,
    client=Depends(get_odoo_client),
):
    """
    Valida de uma vez os pickings pendentes do Pedido de Venda.
    """
    return InventoryService.button_validate_sales_order(
        client,
        pedido_venda_id,
    )

####################################
#  CONSULTA DE PICKINGS POR NOTA FISCAL
####################################
#
#  Busca os pickings de recebimento no Odoo utilizando o número
#  da nota fiscal informado como filtro.
#
#  O resultado da consulta é retornado pelo InventoryService.
#
####################################

@router.get("/api/inventario/pickings")
async def filter_nf(nf_number: str, client=Depends(get_odoo_client)):
    return InventoryService.filter_nf(client, nf_number)



####################################
#  LISTAGEM DAS CAUSAS DE NÃO CONFORMIDADE
####################################
#
#  Retorna as causas de não conformidade disponíveis no Odoo.
#
#  Essas informações são utilizadas durante o processo de criação
#  de um alerta de qualidade.
#
####################################

@router.get("/api/quality-alert/causas")
def list_quality_causes(client=Depends(get_odoo_client)):
    """
    Retorna as causas de não conformidade disponíveis no Odoo.
    """

    return InventoryService.list_quality_causes(client)



####################################
#  CRIAÇÃO DE ALERTA DE QUALIDADE
####################################
#
#  Cria um novo alerta de qualidade no Odoo.
#
#  Os dados enviados na requisição são recebidos através do schema
#  QualityAlert e encaminhados ao InventoryService para criação
#  do registro no Odoo.
#
####################################

@router.post("/api/quality-alert")
def create_quality_alert(quality_alert_data: QualityAlert = Body(...), client=Depends(get_odoo_client)):
    """
    Cria um alerta de qualidade no Odoo.
    """
    create_quality_alert = InventoryService.create_quality_alert(client, quality_alert_data)
    return {"success": True, "message": "Alerta de qualidade criado com sucesso."}


####################################
#  RESPONSÁVEIS PELA SEPARAÇÃO
####################################

@router.get("/api/inventario/responsaveis")
def list_responsible_users(
    client: OdooClient = Depends(get_odoo_client),
):
    """
    Retorna os usuários ativos disponíveis para
    serem definidos como responsáveis pela separação.
    """

    return InventoryService.list_active_responsible_users(client)

####################################
#  EMBALAGENS DISPONÍVEIS
####################################

@router.get("/api/inventario/embalagens")
def list_package_types(
    client: OdooClient = Depends(get_odoo_client),
):
    """
    Retorna os tipos de embalagem disponíveis
    a partir do stock.picking.sale.wizard.
    """

    return InventoryService.list_package_types(client)


####################################
#  GERAR PACOTE
####################################

@router.post("/api/inventario/gerar-pacote")
def gerar_pacote(
    data: dict = Body(...),
    client: OdooClient = Depends(get_odoo_client),
):
    """
    Cria o wizard de embalagem no Odoo
    e executa action_put_in_pack.
    """

    return InventoryService.action_put_in_pack(
        client,
        data.get("picking_ids", []),
        data.get("move_line_ids", []),
        data.get("package_type_id"),
    )

####################################
#  FINALIZAR
####################################

@router.post("/api/inventario/finalizar")
def finalizar(
    data: dict = Body(...),
    client: OdooClient = Depends(get_odoo_client),
):
    """
    Cria o wizard de finalização no Odoo
    e executa action_finalizar.
    """

    return InventoryService.action_finalizar(
        client,
        data.get("picking_ids", []),
        data.get("move_line_ids", []),
    )

####################################
#  MARCAR MOVE LINES PARA PACOTE
####################################

@router.post("/api/inventario/marcar-para-pacote")
def marcar_para_pacote(
    data: Dict[str, Any] = Body(...),
    client: OdooClient = Depends(get_odoo_client),
):
    """
    Marca as move lines selecionadas para pacote no Odoo.
    """

    move_line_ids = data.get("move_line_ids")

    if not move_line_ids:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Nenhuma linha de movimentação foi informada.",
        )

    try:
        move_line_ids = [
            int(move_line_id)
            for move_line_id in move_line_ids
        ]
    except (TypeError, ValueError):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Os IDs das linhas de movimentação são inválidos.",
        )

    return InventoryService.marcar_para_pacote(
        client,
        move_line_ids,
    )

####################################
#  REMOVER MOVE LINES DO PACOTE
####################################

@router.post("/api/inventario/tirar-do-pacote")
def tirar_do_pacote(
    data: Dict[str, Any] = Body(...),
    client: OdooClient = Depends(get_odoo_client),
):
    """
    Remove as move lines selecionadas do pacote no Odoo.
    """

    move_line_ids = data.get("move_line_ids")

    if not move_line_ids:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Nenhuma linha de movimentação foi informada.",
        )

    try:
        move_line_ids = [
            int(move_line_id)
            for move_line_id in move_line_ids
        ]
    except (TypeError, ValueError):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Os IDs das linhas de movimentação são inválidos.",
        )

    return InventoryService.tirar_do_pacote(
        client,
        move_line_ids,
    )

@router.post("/api/inventario/selecionar-todos")
def selecionar_todos(
    data: dict = Body(...),
    client: OdooClient = Depends(get_odoo_client),
):
    return InventoryService.action_select_all(
        client,
        data.get("picking_ids", []),
        data.get("move_line_ids", []),
    )

@router.post("/api/inventario/pickings/{picking_id}/responsavel")
def set_responsible_user(
    picking_id: int,
    data: Dict[str, Any] = Body(...),
    client: OdooClient = Depends(get_odoo_client),
):
    """
    Define o responsável pela separação do picking.
    """

    user_id = data.get("user_id")

    if not user_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="O responsável deve ser informado.",
        )

    try:
        user_id = int(user_id)
    except (TypeError, ValueError):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="O ID do usuário informado é inválido.",
        )

    try:
        return InventoryService.set_picking_responsible(
            client,
            picking_id,
            user_id,
        )
    except ValueError as error:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(error),
        )


####################################
#  ATUALIZAÇÃO DA QUANTIDADE RECEBIDA
####################################
#
#  Atualiza a quantidade efetivamente recebida de um picking no Odoo.
#
#  Os dados recebidos são validados através do schema
#  ReceivedQuantity e enviados ao InventoryService, que realiza
#  a atualização no Odoo.
#
####################################

@router.post("/api/received_quantity")
def received_quantity(data: ReceivedQuantity = Body(...), client=Depends(get_odoo_client)):
    """
    Atualiza a quantidade recebida para um picking no Odoo.
    """
    InventoryService.update_received_quantity(client,data)

    return {
        "success": True,
        "message": "Quantidade recebida atualizada com sucesso."
    }

####################################
#  ATUALIZAÇÃO o Peso do picking
####################################
#
#  Atualiza o peso do picking (separacao).
#
####################################

@router.post("/api/peso-value")
def update_peso(data = Body(...), client=Depends(get_odoo_client)):
    """
    Atualiza peso do picking no Odoo.
    """
    InventoryService.update_peso_picking(client,data)

    return {
        "success": True,
        "message": "Peso atualizada com sucesso."
    }


####################################
#  REGISTRO DAS FOTOS DO PICKING
####################################
#
#  Recebe as fotos capturadas pelo frontend e envia ao Odoo.
#
#  As imagens somente são persistidas quando o usuário confirma
#  o registro das fotos.
#
####################################

@router.post("/api/inventario/pickings/photos")
def save_picking_photos(data: SavePickingPhotos = Body(...), client=Depends(get_odoo_client)):
    """
    Registra as fotos de um picking no Odoo.
    """

    return InventoryService.save_picking_photos(client,data,)


@router.get("/api/inventario/pickings/{picking_id}/photos")
def list_picking_photos(picking_id: int, client=Depends(get_odoo_client)):
    """
    Lista as fotos já registradas de um picking, para permitir alterá-las
    antes da validação.
    """

    return InventoryService.list_picking_photos(client, picking_id)

@router.post("/api/inventario/batches/{batch_id}/canhoto")
def save_batch_canhoto(
    batch_id: int,
    data: Dict[str, Any] = Body(...),
    client: OdooClient = Depends(get_odoo_client),
):
    """Registra a foto do canhoto no batch do Odoo."""
    return InventoryService.save_batch_canhoto(client, batch_id, data.get("photo"))

@router.post("/api/inventario/batches/{batch_id}/confirmar")
def confirm_batch(
    batch_id: int,
    client: OdooClient = Depends(get_odoo_client),
):
    """Confirma o batch no Odoo."""
    return InventoryService.confirm_batch(client, batch_id)

@router.post("/api/inventario/pickings/{picking_id}/barcode")
def receive_barcode(picking_id: int, data: BarcodeScan = Body(...), client: OdooClient = Depends(get_odoo_client)):
    """Recebe o código de barras lido para o picking informado."""
    return InventoryService.preencher_local_destino(client, picking_id, data.barcode)


@router.get("/api/inventario/pickings/{picking_id}/location")
def list_inventory_locations(picking_id: int,client: OdooClient = Depends(get_odoo_client)):

    return InventoryService.list_inventory_locations(client,picking_id,)


@router.post("/api/inventario/pickings/{picking_id}/location")
def set_picking_location(picking_id: int,data: Dict[str, Any] = Body(...),client: OdooClient = Depends(get_odoo_client)):
    location_id = data.get("location_id")

    if not location_id:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,detail="O local deve ser informado.")

    try:
        location_id = int(location_id)
    except (TypeError, ValueError):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,detail="O ID do local informado é inválido.")

    return InventoryService.set_destination_location(client, picking_id, location_id,)


####################################
#  CHAT DO RECEBIMENTO
####################################

@router.get("/api/inventario/pickings/{picking_id}/chat")
def get_picking_chat(picking_id: int, client: OdooClient = Depends(get_odoo_client),):

    """
    Retorna o histórico do Chatter do picking.
    """

    return InventoryService.list_chat_messages(client, picking_id)


@router.post("/api/inventario/pickings/{picking_id}/chat")
def post_picking_chat(picking_id: int,data: Dict[str, Any] = Body(...),client: OdooClient = Depends(get_odoo_client),):

    """
    Publica uma mensagem no Chatter do picking.
    """

    message = data.get("message", "")

    return InventoryService.post_chat_message(client,picking_id,message)


####################################
#  BENEFICIAMENTO (ação 1891 do stock.picking)
####################################

@router.post("/api/inventario/pickings/{picking_id}/beneficiamento")
def post_picking_beneficiamento(picking_id: int, client: OdooClient = Depends(get_odoo_client),):

    """
    Executa a ação "Consulte Beneficiamento" (ação 1891) sobre o picking
    e devolve os campos do formulário para exibição no modal.
    """

    return InventoryService.open_beneficiamento(client, picking_id)


####################################
#  ETAPA BENEFICIAMENTO (modelo beneficiamento)
####################################

def parse_positive_ids(values: Any, detail: str) -> list[int]:
    """Converte a lista recebida em IDs inteiros positivos, sem repetição."""
    if not isinstance(values, list) or not values:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)
    try:
        ids = [int(value) for value in values]
    except (TypeError, ValueError):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)
    if any(value <= 0 for value in ids):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)
    return list(dict.fromkeys(ids))


@router.post("/api/inventario/beneficiamentos/{beneficiamento_id}/criar-lote")
def create_beneficiamento_batch(beneficiamento_id: int, client: OdooClient = Depends(get_odoo_client)):
    """
    Botão "Criar Lote": executa beneficiamento.action_create_batch no registro.
    """
    return InventoryBeneficiamentoService.create_batch(client, beneficiamento_id)


@router.get("/api/inventario/beneficiamentos/{beneficiamento_id}/misturar-material")
def list_beneficiamento_mix_options(beneficiamento_id: int, client: OdooClient = Depends(get_odoo_client)):
    """
    Fornecedores e itens disponíveis no modal "Misturar Material".
    """
    return InventoryBeneficiamentoService.list_mix_options(client, beneficiamento_id)


def parse_supplier_selection(data: Dict[str, Any], items_detail: str) -> tuple[int, list[int]]:
    """Valida o fornecedor e os itens escolhidos nos modais do beneficiamento."""
    try:
        supplier_id = int(data.get("fornecedor_id"))
    except (TypeError, ValueError):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Selecione o fornecedor.")
    if supplier_id <= 0:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Selecione o fornecedor.")

    return supplier_id, parse_positive_ids(data.get("beneficiamento_ids"), items_detail)


@router.post("/api/inventario/beneficiamentos/misturar-material")
def mix_beneficiamento_material(data: Dict[str, Any] = Body(...), client: OdooClient = Depends(get_odoo_client)):
    """
    Botão "Concluído" do modal "Misturar Material": cria o batch.wizard com o
    fornecedor e os itens escolhidos e executa action_create_batch.
    """
    supplier_id, beneficiamento_ids = parse_supplier_selection(data, "Selecione ao menos um item para misturar.")
    return InventoryBeneficiamentoService.mix_material(client, supplier_id, beneficiamento_ids)


@router.get("/api/inventario/beneficiamentos/{beneficiamento_id}/gerar-relatorio")
def list_beneficiamento_report_options(beneficiamento_id: int, client: OdooClient = Depends(get_odoo_client)):
    """
    Fornecedores e itens (com lote) disponíveis no modal "Gerar Relatório".
    """
    return InventoryBeneficiamentoService.list_report_options(client, beneficiamento_id)


@router.post("/api/inventario/beneficiamentos/gerar-relatorio")
def generate_beneficiamento_report(data: Dict[str, Any] = Body(...), client: OdooClient = Depends(get_odoo_client)):
    """
    Botão "Gerar Relatório" do modal: cria o beneficiamento.wizard e executa
    action_gerar_subcontratado_consolidado.
    """
    supplier_id, beneficiamento_ids = parse_supplier_selection(data, "Selecione ao menos um item para o relatório.")
    return InventoryBeneficiamentoService.generate_report(client, supplier_id, beneficiamento_ids)


@router.get("/api/inventario/beneficiamentos/{beneficiamento_id}/relatorio-pdf")
def download_beneficiamento_report_pdf(beneficiamento_id: int, client: OdooClient = Depends(get_odoo_client)):
    """
    Opção "Baixar PDF do relatório": devolve o PDF do subcontratado.consolidado
    do beneficiamento como download.
    """
    pdf, filename = InventoryBeneficiamentoService.download_report_pdf(client, beneficiamento_id)
    return Response(
        content=pdf,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
        },
    )


@router.post("/api/inventario/beneficiamentos/{beneficiamento_id}/corrigir-peso")
def request_beneficiamento_weight_correction(beneficiamento_id: int, client: OdooClient = Depends(get_odoo_client)):
    """
    Botão "Solicitar Correção de Peso": mesmo fluxo da separação, aplicado
    ao picking de origem do beneficiamento.
    """
    return InventoryBeneficiamentoService.request_weight_correction(client, beneficiamento_id)


@router.post("/api/inventario/beneficiamentos/{beneficiamento_id}/rascunho-fatura")
def create_beneficiamento_invoice_draft(beneficiamento_id: int, client: OdooClient = Depends(get_odoo_client)):
    """
    Botão "Criar Rascunho da Fatura": fatura o picking de origem pelo
    wizard stock.invoice.onshipping (open_invoice).
    """
    return InventoryBeneficiamentoService.create_invoice_draft(client, beneficiamento_id)


@router.post("/api/inventario/beneficiamentos/{beneficiamento_id}/consultar")
def consult_beneficiamento(beneficiamento_id: int, client: OdooClient = Depends(get_odoo_client)):
    """
    Aba "Consultar Beneficiamento": botão "Consulte" do formulário do
    beneficiamento (action_consulte_informacao_subcontratacao).
    """
    return InventoryBeneficiamentoService.consult(client, beneficiamento_id)


@router.post("/api/inventario/beneficiamentos/{beneficiamento_id}/concluir")
def conclude_beneficiamento(beneficiamento_id: int, client: OdooClient = Depends(get_odoo_client)):
    """
    Botão "Concluir": executa beneficiamento.action_validate (botão "Validar" do Odoo).
    """
    return InventoryBeneficiamentoService.conclude(client, beneficiamento_id)


def parse_number(value: Any, detail: str, *, minimum: float = 0, allow_minimum: bool = False) -> float:
    """Converte o número recebido, exigindo valor acima (ou a partir) do mínimo."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)
    if number != number or number < minimum or (number == minimum and not allow_minimum):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)
    return number


@router.post("/api/inventario/beneficiamentos/{beneficiamento_id}/peso")
def add_beneficiamento_weight(beneficiamento_id: int, data: Dict[str, Any] = Body(...), client: OdooClient = Depends(get_odoo_client)):
    """
    Botão "Adicionar Peso": grava o peso e a quantidade concluída.
    O Odoo move o registro para a Montagem de Carga.
    """
    weight = parse_number(data.get("peso"), "Informe um peso maior que zero.")

    done_quantity = data.get("qtd_concluida")
    if done_quantity not in (None, ""):
        done_quantity = parse_number(done_quantity, "Informe uma quantidade concluída válida.", allow_minimum=True)
    else:
        done_quantity = None

    return InventoryBeneficiamentoService.add_weight(client, beneficiamento_id, weight, done_quantity)


@router.get("/api/inventario/beneficiamentos/fornecedores")
def list_beneficiamento_suppliers(termo: str = "", client: OdooClient = Depends(get_odoo_client)):
    """
    Fornecedores (res.partner) para o campo editável "Fornecedor", filtrados por nome.
    """
    return InventoryBeneficiamentoService.list_suppliers(client, termo)


@router.post("/api/inventario/beneficiamentos/{beneficiamento_id}/fornecedor")
def update_beneficiamento_supplier(beneficiamento_id: int, data: Dict[str, Any] = Body(...), client: OdooClient = Depends(get_odoo_client)):
    """
    Campo editável "Fornecedor": grava fornecedor_subcontratacao_id.
    """
    try:
        supplier_id = int(data.get("fornecedor_id"))
    except (TypeError, ValueError):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Selecione o fornecedor.")
    if supplier_id <= 0:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Selecione o fornecedor.")

    return InventoryBeneficiamentoService.update_supplier(client, beneficiamento_id, supplier_id)


@router.post("/api/inventario/beneficiamentos/{beneficiamento_id}/quantidade-concluida")
def update_beneficiamento_done_quantity(beneficiamento_id: int, data: Dict[str, Any] = Body(...), client: OdooClient = Depends(get_odoo_client)):
    """
    Campo editável "Quantidade Concluída" da tela do picking: grava qtd_concluida.
    """
    done_quantity = parse_number(data.get("qtd_concluida"), "Informe uma quantidade concluída válida.", allow_minimum=True)
    return InventoryBeneficiamentoService.update_done_quantity(client, beneficiamento_id, done_quantity)


@router.post("/api/inventario/beneficiamentos/{beneficiamento_id}/volumes")
def add_beneficiamento_volumes(beneficiamento_id: int, data: Dict[str, Any] = Body(...), client: OdooClient = Depends(get_odoo_client)):
    """
    Botão "Adicionar Volume": grava a quantidade de volumes.
    """
    volumes = parse_number(data.get("volumes"), "Informe uma quantidade de volumes maior que zero.")
    if not volumes.is_integer():
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="A quantidade de volumes deve ser um número inteiro.")

    return InventoryBeneficiamentoService.add_volumes(client, beneficiamento_id, int(volumes))


@router.post("/api/inventario/beneficiamentos/{beneficiamento_id}/alerta-qualidade")
def create_beneficiamento_quality_alert(beneficiamento_id: int, quality_alert_data: QualityAlert = Body(...), client: OdooClient = Depends(get_odoo_client)):
    """
    Botão "Alerta de Qualidade": cria o quality.alert com os valores padrão
    de beneficiamento.action_quality_alert e os dados do modal.
    """
    return InventoryBeneficiamentoService.create_quality_alert(client, beneficiamento_id, quality_alert_data)


@router.post("/api/inventario/beneficiamentos/{beneficiamento_id}/imprimir-etiqueta")
def print_beneficiamento_label(beneficiamento_id: int, client: OdooClient = Depends(get_odoo_client)):
    """
    Botão "Imprimir Etiqueta": gera a etiqueta do batch para o IoT.
    """
    return InventoryBeneficiamentoService.print_label(client, beneficiamento_id)


####################################
#  FOLLOW-UP DO PEDIDO DE VENDA
####################################

@router.get("/api/inventario/pickings/{picking_id}/followup")
def get_picking_followup(picking_id: int, client: OdooClient = Depends(get_odoo_client),):

    """
    Retorna o histórico de follow-up do pedido de venda ligado ao picking.
    Usado quando o picking possui pedido de venda; caso contrário use o chat.
    """

    return FollowupService.get_history(client, picking_id)


@router.post("/api/inventario/pickings/{picking_id}/followup")
def post_picking_followup(picking_id: int, data: Dict[str, Any] = Body(...), client: OdooClient = Depends(get_odoo_client),):

    """
    Registra uma mensagem de follow-up no pedido de venda ligado ao picking.
    """

    message = data.get("mensagem", data.get("message", ""))

    return FollowupService.post_message(client, picking_id, message)



####################################
#  REFRESH DOS PICKINGS
####################################

@router.get("/api/inventario/pickings/refresh/{stage_key}")
async def refresh_pickings(stage_key: str,client: OdooClient = Depends(get_odoo_client),):
    """
    Atualiza os recebimentos da etapa atual.

    Utilizado pelo Pull to Refresh do frontend.
    """
    stage = get_stage(stage_key)
    records = list_stage_records(client, stage)
    return JSONResponse(
        content=records,
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
            "Pragma": "no-cache",
            "Expires": "0",
        },
    )

####################################
#  Ação para replicar peso nos pickings da Separação
####################################

@router.post("/api/inventario/helpdesk/falta-material")
def action_missing_material_helpdesk(
    picking_data: MissingMaterialHelpdesk,
    client: OdooClient = Depends(get_odoo_client),
):
    """Cria um ticket de falta de material no helpdesk do Odoo."""
    return InventoryService.action_missing_material_helpdesk(
        client,
        picking_data.model_dump(),
    )


@router.post("/api/replicar-peso")
def action_replicar_peso(picking_data=Body(...), client=Depends(get_odoo_client)):
    """
    Chama a ação no Odoo que replica determinado peso para todos as linhas do picking na separação.
    """
    replicar_peso = InventoryService.action_replicar_peso(client, picking_data) 
    return {"success": True, "message": "Peso atualizado com sucesso."}

@router.post("/api/inventario/pickings/{picking_id}/conferir-separacao")
def action_conferir_separacao(picking_data = Body(...),client: OdooClient = Depends(get_odoo_client)):
    """
    Chama a ação no servidor que adiciona o marcador de conferir a separacao.
    """
    return InventoryService.action_conferir_separacao(client, picking_data)

@router.post("/api/inventario/pickings/{picking_id}/conferido-separacao")
def action_conferido_separacao(picking_data = Body(...),client: OdooClient = Depends(get_odoo_client)):
    """
    Chama a ação no servidor que adiciona o marcador de conferir a separacao.
    """
    return InventoryService.action_conferido_separacao(client, picking_data)

@router.post("/api/inventario/pickings/{picking_id}/corrigir-peso-divergente")
def action_corrigir_peso_produto(picking_data = Body(...),client: OdooClient = Depends(get_odoo_client)):
    """
    Abre e valida o wizard do helpdesk de coreção de peso do produto.
    """
    return InventoryService.action_corrigir_peso_produto(client, picking_data)

@router.post("/api/inventario/pickings/{picking_id}/enviar-conferencia-expedicao")
def enviar_conferencia_expedicao(picking_data = Body(...),client: OdooClient = Depends(get_odoo_client)):
    """
    Chama a ação no servidor que preenche o campo x_studio_local_definido.
    """
    return InventoryService.action_local_definido(client, picking_data)