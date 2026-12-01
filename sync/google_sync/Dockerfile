FROM python:3.13-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY sync_google.py .
COPY google_config/ google_config/
ENTRYPOINT ["python", "sync_google.py"]
