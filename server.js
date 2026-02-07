const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

const PORT = process.env.PORT || 3000;
const path = require('path');

// Хранилище игроков и матчей
const players = new Map();
const waitingPlayers = [];
const activeMatches = new Map();

// Верификация Telegram данных
function verifyTelegramWebAppData(telegramInitData, botToken) {
    const initData = new URLSearchParams(telegramInitData);
    const hash = initData.get('hash');
    initData.delete('hash');
    
    const dataCheckString = Array.from(initData.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}=${value}`)
        .join('\n');
    
    const secretKey = crypto.createHmac('sha256', 'WebAppData')
        .update(botToken)
        .digest();
    
    const calculatedHash = crypto.createHmac('sha256', secretKey)
        .update(dataCheckString)
        .digest('hex');
    
    return hash === calculatedHash;
}

// Middleware
app.use(express.json());
app.use(express.static(__dirname));

// Главная страница
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// WebSocket соединения
io.on('connection', (socket) => {
    console.log('Новое подключение:', socket.id);

    // Регистрация игрока
    socket.on('register', (userData) => {
        const player = {
            id: socket.id,
            telegramId: userData.telegramId,
            name: userData.name,
            avatar: userData.avatar,
            stats: userData.stats || { wins: 0, losses: 0, draws: 0 }
        };

        players.set(socket.id, player);
        
        // Отправка количества онлайн игроков
        io.emit('online_count', players.size);
        
        socket.emit('registered', { success: true, player });
    });

    // Поиск случайного соперника
    socket.on('find_match', () => {
        const player = players.get(socket.id);
        if (!player) return;

        // Проверяем, есть ли ожидающие игроки
        if (waitingPlayers.length > 0) {
            const opponentId = waitingPlayers.shift();
            const opponent = players.get(opponentId);

            if (opponent && io.sockets.sockets.get(opponentId)) {
                // Создаем матч
                const matchId = `match_${Date.now()}_${Math.random()}`;
                const match = {
                    id: matchId,
                    players: [socket.id, opponentId],
                    choices: {},
                    startTime: Date.now()
                };

                activeMatches.set(matchId, match);

                // Уведомляем обоих игроков
                socket.emit('match_found', {
                    matchId,
                    opponent: {
                        id: opponent.id,
                        name: opponent.name,
                        avatar: opponent.avatar
                    }
                });

                io.to(opponentId).emit('match_found', {
                    matchId,
                    opponent: {
                        id: player.id,
                        name: player.name,
                        avatar: player.avatar
                    }
                });

                // Запускаем таймер матча (10 секунд)
                setTimeout(() => {
                    processMatch(matchId);
                }, 10000);
            } else {
                // Оппонент отключился, добавляем текущего игрока в очередь
                waitingPlayers.push(socket.id);
            }
        } else {
            // Добавляем игрока в очередь ожидания
            waitingPlayers.push(socket.id);
        }
    });

    // Получение выбора игрока
    socket.on('make_choice', (data) => {
        const { matchId, choice } = data;
        const match = activeMatches.get(matchId);

        if (!match) return;

        // Сохраняем выбор
        match.choices[socket.id] = choice;

        // Если оба игрока сделали выбор, обрабатываем результат
        if (Object.keys(match.choices).length === 2) {
            processMatch(matchId);
        }
    });

    // Отмена поиска
    socket.on('cancel_search', () => {
        const index = waitingPlayers.indexOf(socket.id);
        if (index > -1) {
            waitingPlayers.splice(index, 1);
        }
    });

    // Отключение
    socket.on('disconnect', () => {
        console.log('Отключение:', socket.id);
        
        // Удаляем из очереди ожидания
        const index = waitingPlayers.indexOf(socket.id);
        if (index > -1) {
            waitingPlayers.splice(index, 1);
        }

        // Находим активные матчи игрока
        activeMatches.forEach((match, matchId) => {
            if (match.players.includes(socket.id)) {
                // Уведомляем оппонента об отключении
                const opponentId = match.players.find(id => id !== socket.id);
                if (opponentId) {
                    io.to(opponentId).emit('opponent_disconnected');
                }
                activeMatches.delete(matchId);
            }
        });

        players.delete(socket.id);
        io.emit('online_count', players.size);
    });
});

// Обработка результата матча
function processMatch(matchId) {
    const match = activeMatches.get(matchId);
    if (!match) return;

    const [player1Id, player2Id] = match.players;
    
    // Если не все сделали выбор, назначаем случайный
    if (!match.choices[player1Id]) {
        match.choices[player1Id] = ['rock', 'paper', 'scissors'][Math.floor(Math.random() * 3)];
    }
    if (!match.choices[player2Id]) {
        match.choices[player2Id] = ['rock', 'paper', 'scissors'][Math.floor(Math.random() * 3)];
    }

    const choice1 = match.choices[player1Id];
    const choice2 = match.choices[player2Id];

    // Определяем победителя
    const result1 = determineResult(choice1, choice2);
    const result2 = determineResult(choice2, choice1);

    // Отправляем результаты
    io.to(player1Id).emit('match_result', {
        result: result1,
        playerChoice: choice1,
        opponentChoice: choice2
    });

    io.to(player2Id).emit('match_result', {
        result: result2,
        playerChoice: choice2,
        opponentChoice: choice1
    });

    // Обновляем статистику
    const player1 = players.get(player1Id);
    const player2 = players.get(player2Id);

    if (player1) {
        if (result1 === 'win') player1.stats.wins++;
        else if (result1 === 'lose') player1.stats.losses++;
        else player1.stats.draws++;
    }

    if (player2) {
        if (result2 === 'win') player2.stats.wins++;
        else if (result2 === 'lose') player2.stats.losses++;
        else player2.stats.draws++;
    }

    // Удаляем матч
    activeMatches.delete(matchId);
}

function determineResult(playerChoice, opponentChoice) {
    if (playerChoice === opponentChoice) return 'draw';
    
    const wins = {
        rock: 'scissors',
        paper: 'rock',
        scissors: 'paper'
    };

    return wins[playerChoice] === opponentChoice ? 'win' : 'lose';
}

server.listen(PORT, () => {
    console.log(`Сервер запущен на порту ${PORT}`);
});
