FROM python:3.12-slim

WORKDIR /app
COPY services/collab/requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY services/collab /app/services/collab

ENV PYTHONPATH=/app
EXPOSE 8780
CMD ["uvicorn", "services.collab.app.fastapi_app:app", "--host", "0.0.0.0", "--port", "8780"]
