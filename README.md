# Resenha

Salas de chat, voz e compartilhamento de tela pra jogar com os amigos. Seus amigos entram pelo navegador, sem instalar nada.

## O que tem

- **Salas por link**: crie uma sala (ex.: `noite-de-cs`), clique em **Convidar** e mande o link.
- **Só entra quem você deixar**: quem cria a sala é o dono (coroa). Quem abre o link fica esperando na porta até o dono clicar em **Permitir**. Quem já foi aceito volta direto se a conexão cair. O dono pode **Remover** alguém a qualquer momento, e aí a pessoa precisa pedir de novo. Se o dono sair, a coroa passa para quem está há mais tempo na sala.
- **Chat em tempo real** com aviso de "fulano está digitando…".
- **Links de vídeo tocam no chat**: YouTube (inclusive Shorts e `?t=` com o tempo), Twitch (canal, VOD e clipe), Vimeo, Streamable, arquivos `.mp4`/`.webm` e imagens (`.png`, `.jpg`, `.gif`, `.webp`).
- **Chamar atenção**: o sininho ao lado do nome de alguém faz a tela do Resenha dessa pessoa tremer e tocar um alerta. Se a aba estiver em segundo plano, o título pisca e aparece uma notificação do sistema. O sininho ao lado do "enviar" chama todo mundo. Dá pra chamar de novo a cada 8 segundos.
- **Canais de voz por jogo**: Geral, Counter-Strike 2 e League of Legends. É só clicar para entrar ou trocar de canal. Cada canal só ouve e só vê a tela de quem está nele. O dono da sala pode criar canais novos e apagar os que não usa.
- **Imagens no chat**: botão de anexar, Ctrl+V ou arrastar para a conversa. Clicando, a imagem abre grande. JPG, PNG, GIF e WEBP de até 3 MB (fotos grandes são reduzidas automaticamente). As imagens ficam só na memória do servidor e somem quando a sala fecha.
- **Leve e escura**: modo escuro por padrão (botão de sol/lua para o modo claro), sem fontes externas, vídeos do chat só carregam quando você clica e a página guarda só as últimas 200 mensagens.
- **Sons de entrada e saída**: toca um som quando alguém entra ou sai da sala ou do seu canal de voz (fica mudo se você desligar o som).
- **Configurações** (engrenagem ao lado do seu nome): escolher microfone e saída de som, testar o microfone, ajustar a sensibilidade (o microfone só abre quando você fala), volume do soundboard e status.
- **Status**: Disponível, Ausente ou Não perturbe, com uma frase como "Jogando CS2" que aparece embaixo do seu nome.
- **Volume de cada amigo de 0% a 200%**: clique (ou botão direito) no nome dele no canal de voz. O navegador lembra o volume de cada um.
- **@menções**: digite @ para escolher alguém (ou @todos). A pessoa recebe som, destaque e notificação.
- **Editar e apagar mensagens**: passe o mouse na sua mensagem. O dono da sala e o administrador também podem apagar mensagens dos outros.
- **Soundboard**: botão de nota musical nos controles de voz, com 8 efeitos que todo mundo do canal ouve.
- **Arrastar para outro canal**: arraste o nome de alguém e solte em outro canal. Quem está na voz é movido na hora; quem está só no chat recebe um convite para entrar.
- **Menu da pessoa** (botão direito no nome ou no "⋯"): ajustar volume, chamar atenção, mover para outro canal, tornar/tirar moderador e remover da sala.
- **Moderadores**: o dono (ou o administrador) pode tornar alguém moderador (escudinho ao lado do nome). Moderadores podem mover pessoas, remover e aceitar/recusar quem pede para entrar, e apagar mensagens. Ninguém remove o dono nem o administrador, e moderador não remove outro moderador.
- **Voz** com mutar (Ctrl+M), desligar o som de todos, volume individual (clique no nome da pessoa) e destaque em quem está falando.
- **Compartilhar tela ou jogo** em até 1080p/60fps, com o som do jogo (Chrome/Edge). Quem está só no chat também consegue assistir. Dá pra abrir em tela cheia com duplo clique.

## Rodar no seu PC

Você precisa do [Node.js](https://nodejs.org) 18 ou mais novo.

```bash
npm install
npm start
```

Depois é só abrir http://localhost:3000.

### Deixar os amigos entrarem (sem hospedar em lugar nenhum)

O navegador só libera microfone e tela em **HTTPS**, então você precisa de um túnel. O mais simples é o Cloudflare Tunnel, que é gratuito e não pede conta:

1. Instale o `cloudflared`: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
2. Com o `npm start` rodando, abra outro terminal e rode:
   ```bash
   cloudflared tunnel --url http://localhost:3000
   ```
3. Ele mostra um endereço `https://algo-aleatorio.trycloudflare.com`. Mande esse link pros amigos.

O endereço muda toda vez que você roda o comando, e só funciona enquanto seu PC estiver ligado com os dois terminais abertos.

## Hospedar de graça (link fixo, funciona com seu PC desligado)

No **Render** (https://render.com):

1. Suba esta pasta para um repositório no GitHub.
2. No Render, vá em **New → Web Service** e escolha o repositório.
3. Use **Build Command** `npm install` e **Start Command** `npm start`. Escolha o plano **Free**.
4. Pronto: você recebe um link `https://seu-app.onrender.com`.

O plano grátis "dorme" depois de uns 15 minutos sem uso. O primeiro acesso depois disso demora uns 50 segundos pra acordar, e depois fica normal.

O Railway e o Fly.io também funcionam do mesmo jeito.

## Só o administrador cria salas

No Render, em **Environment**, crie a variável `ADMIN_KEY` com uma senha que só você sabe e salve (o Render publica de novo sozinho).

- Para abrir uma sala, clique em **"Sou o administrador"** na tela de entrada e digite essa chave. Ela fica guardada no seu navegador depois da primeira vez.
- Quem não tem a chave só consegue entrar em salas que você já abriu, e ainda precisa ser aceito pelo dono.
- Se você entrar com a chave numa sala que já está aberta, entra direto e assume a coroa.
- A sala que você abre **fica aberta mesmo vazia**, até você clicar em **Fechar sala** (só aparece para o administrador). Quem você já aceitou entra direto; quem é novo só consegue pedir para entrar quando alguém da sala está online.
- O servidor tem um **robô que o mantém acordado**: a cada 10 minutos ele acessa o próprio endereço, então o plano grátis do Render não dorme e as salas não somem. Para desligar, crie a variável `KEEP_AWAKE` com o valor `0`. Ligado o mês todo, ele usa cerca de 744 das 750 horas grátis do Render, então funciona para um serviço só.
- Sem a variável `ADMIN_KEY`, qualquer pessoa pode criar salas.

## Se algum amigo não conseguir ouvir ou ver a tela

A conexão de voz e vídeo vai direto entre os computadores (P2P). Algumas redes bloqueiam isso, como as de faculdade, de empresa e certas operadoras com CGNAT. Nesses casos é preciso um servidor **TURN**, que faz o repasse do áudio e do vídeo.

O Metered (https://www.metered.ca/stun-turn) tem um plano gratuito. Crie uma conta, pegue os dados e configure estas variáveis de ambiente (no Render ficam em **Environment**):

```
TURN_URL=turn:seu-servidor.metered.live:80,turn:seu-servidor.metered.live:443?transport=tcp
TURN_USER=seu-usuario
TURN_PASS=sua-senha
```

## Limites

- **Até umas 6 pessoas na voz** com boa qualidade. Cada pessoa manda o áudio para todas as outras, e quem transmite a tela manda o vídeo para cada um que está na sala. A sala aceita até 12 pessoas (`MAX_USERS` em `server.js`).
- **Qualidade da tela** depende do seu upload. Com uns 10 Mbps de upload dá para transmitir em 1080p para 2 ou 3 amigos.
- **Áudio do jogo**: só sai no Chrome/Edge para Windows ao escolher "Tela inteira" ou uma aba. Em janela específica, ou no Mac, o vídeo vai sem o som do jogo.
- **Histórico do chat** fica só na memória. Ele some quando todo mundo sai da sala ou quando o servidor reinicia.
- **A sala fecha quando todo mundo sai.** Quem abrir o mesmo nome de sala depois vira o novo dono, então use um nome difícil de adivinhar.

## Arquivos

- `server.js` é o servidor: salas, chat e o repasse da conexão entre as pessoas.
- `index.html`, `style.css` e `app.js` formam a interface que roda no navegador.
