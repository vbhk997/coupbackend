const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const GameManager = require('./GameManager');

const app = express();
app.use(cors());

const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST'],
    },
});

const gameManager = new GameManager(io);

io.on('connection', (socket) => {
    console.log(`User connected: ${socket.id}`);

    socket.on('create_room', ({ playerName }) => {
        const roomCode = gameManager.createRoom();
        gameManager.joinRoom(socket, roomCode, playerName);
    });

    socket.on('join_room', ({ roomCode, playerName }) => {
        gameManager.joinRoom(socket, roomCode, playerName);
    });

    socket.on('disconnect', () => {
        console.log(`User disconnected: ${socket.id}`);
        gameManager.handleDisconnect(socket);
    });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
});
