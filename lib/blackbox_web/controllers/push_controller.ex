defmodule BlackboxWeb.PushController do
  @moduledoc """
  Localhost push API — `POST /api/v1/{usage,work,tags}`.

  Thin JSON boundary over `Blackbox.Push`: decode body params, delegate, map the
  result to a status. Duplicate `dedup_key` is a 200 (idempotent, not an error);
  validation failures are 422 with per-field messages.
  """
  use BlackboxWeb, :controller

  alias Blackbox.Push

  def usage(conn, params) do
    case Push.usage(params) do
      {:ok, :inserted} -> json(conn, %{status: "inserted"})
      {:ok, :duplicate} -> json(conn, %{status: "duplicate"})
      {:error, errors} -> unprocessable(conn, errors)
    end
  end

  def work(conn, params) do
    case Push.work(params) do
      {:ok, :upserted} -> json(conn, %{status: "upserted"})
      {:error, errors} -> unprocessable(conn, errors)
    end
  end

  def tags(conn, params) do
    case Push.tags(params) do
      {:ok, :registered} -> json(conn, %{status: "registered"})
      {:error, errors} -> unprocessable(conn, errors)
    end
  end

  defp unprocessable(conn, errors) do
    conn
    |> put_status(:unprocessable_entity)
    |> json(%{errors: errors})
  end
end
