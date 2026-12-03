# Imagem de testes da lw_bridge: Lua 5.4 (mesma versão do lua54 'yes' do FiveM) + busted.
FROM alpine:3.20
RUN apk add --no-cache lua5.4 lua5.4-dev luarocks5.4 build-base \
 && luarocks-5.4 install busted 2.2.0-1 \
 && ln -sf /usr/bin/lua5.4 /usr/local/bin/lua \
 && ln -sf /usr/bin/luac5.4 /usr/local/bin/luac
WORKDIR /work
CMD ["sh", "tests/run-in-container.sh"]
