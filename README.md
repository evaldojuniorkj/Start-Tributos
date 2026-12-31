# Start Tributos

Protótipo local para um catálogo de conveniência com ficha de produto, referência de preço e comparação fiscal por contexto. O projeto é independente do Start Loja.

## Abrir no Mac

Na pasta do projeto, execute com Node.js 22 ou mais recente:

    node server.mjs

Abra http://127.0.0.1:4310 no navegador. Para testar:

    node --test test/*.test.mjs

O servidor só atende o próprio computador e não recebe os dados dos formulários. Os cadastros ficam no armazenamento local daquele navegador, perfil e endereço; limpar os dados do site apaga a base local. Não use este protótipo como único armazenamento de uma base real.

## Importar e consultar

- Pesquise por nome, GTIN ou NCM. Produtos de exemplo são fictícios, inclusive preço. O campo GTIN valida o dígito, não consulta o registro do produto. NCM aceita o formato de oito dígitos, sem atribuir classificação nem consultar a tabela oficial.
- Cadastre nome, unidade e fonte. GTIN e NCM são opcionais. Se incluir preço sugerido, informe data, município e fonte. Preço sugerido não é valor fiscal.
- Importe um CSV UTF-8, separado por vírgula ou ponto e vírgula. As colunas obrigatórias são nome, unidade e fonte. Mantenha GTIN como **texto** na planilha. Veja a prévia e as rejeições antes de confirmar. Duplicados por GTIN não sobrescrevem cadastro.
- Selecione um produto e preencha o contexto da operação para comparar Simples Nacional, Lucro Real e Lucro Presumido. Não há regras fiscais reais carregadas nesta versão. A consulta não infere valores ou códigos em caso de falta de dados, ausência de regra revisada ou conflito.

Cabeçalho CSV completo, com preço em centavos:

    nome;gtin;ncm;unidade;fonte;precoCentavos;precoFonte;precoMunicipio;precoData

## Limites

Não emite documento fiscal, não apura tributo e não integra com o Start Loja. O preenchimento das regras reais exige fonte oficial, contexto, vigência e revisão fiscal. Veja [o escopo e as fontes iniciais](docs/escopo-mvp.md).

## API pública e conta do cliente

    HOST=127.0.0.1 PORT=4320 node src/api.mjs

Em `/conta` o cliente cria a conta com e-mail e senha, e cria, acompanha e revoga as próprias chaves. O limite por minuto é da conta, somando as chaves dela. A chave aparece uma vez, na tela, e quem a perde revoga e cria outra.

Para recuperar a senha, a pessoa pede um código de 6 números. Este serviço não manda e-mail: a API do Start X busca os códigos a cada 10 segundos em `POST /v1/recuperacoes/retirar`, com a `START_TRIBUTOS_ADMIN_KEY`, e envia pela conta da plataforma. Se ela não vier por 1 minuto, a tela diz que a recuperação está fora do ar.

A equipe gerencia contas, chaves e produtos pelo Start Admin (menu Start Tributos), que chega aqui pela API do Start X com a mesma `START_TRIBUTOS_ADMIN_KEY`: `GET /v1/contas`, `POST /v1/contas/:id/limite`, `/bloquear` e `/desbloquear`, e `POST /v1/chaves/:id/limite`.
