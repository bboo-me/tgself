FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py .
COPY static ./static
ENV DATA_DIR=/data
VOLUME /data
EXPOSE 8080
CMD ["uvicorn", "app:asgi", "--host", "0.0.0.0", "--port", "8080", "--no-proxy-headers", "--timeout-keep-alive", "75"]
