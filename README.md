# Resenha

Salas de chat, voz e compartilhamento de tela pra jogar com os amigos. Seus amigos entram pelo navegador, sem instalar nada.

## O que tem

- **Salas por link**: crie uma sala (ex.: `noite-de-cs`), clique em **Convidar** e mande o link.
- **Só entra quem você deixar**: quem cria a sala é o dono (coroa). Quem abre o link fica esperando na porta até o dono clicar em **Permitir**. Quem já foi aceito volta direto se a conexão cair. O dono pode **Remover** alguém a qualquer momento, e aí a pessoa precisa pedir de novo. Se o dono sair, a coroa passa para quem está há mais tempo na sala.
- **Chat em tempo real** com aviso de "fulano está digitando…".
- **Links de vídeo tocam no chat**: YouTube (inclusive Shorts e `?t=` com o tempo), Twitch (canal, VOD e clipe), Vimeo, Streamable, arquivos `.mp4`/`.webm` e imagens (`.png`, `.jpg`, `.gif`, `.webp`).
- **Chamar atenção**: o sininho ao lado do nome de alguém faz a tela do Resenha dessa pessoa tremer e tocar um alerta. Se a aba estiver em segundo plano, o título pisca e aparece uma notificação do sistema. O sininho ao lado do "enviar" chama todo mundo. Dá pra chamar de novo a cada 8 segundos.
- **Canais de voz por jogo**: Geral, Counter-Strike 2 e League of Legends. É só clicar para entrar ou trocar de canal. Cada canal só ouve e só vê a tela de quem está nele. O dono da sala pode criar canais novos e apagar os que não usa.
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
