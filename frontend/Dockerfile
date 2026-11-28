# Kept in step with .github/workflows/ci.yml's node-version so the image is built
# on the same major CI validates. 20 could still build the bundle, but the test
# toolchain (jsdom@30 / undici) cannot run on it, and having CI and the image on
# different majors means CI validates something the image never builds.
FROM node:24-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# Relative, not a fixed host: nginx proxies /api/ to the backend container in
# this same compose network, so the browser calls same-origin regardless of
# which host/port the stack is actually reachable on.
ARG VITE_API_URL=
ARG VITE_GOOGLE_CLIENT_ID=
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_GOOGLE_CLIENT_ID=$VITE_GOOGLE_CLIENT_ID
RUN npm run build

FROM nginx:1.27-alpine
COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80
