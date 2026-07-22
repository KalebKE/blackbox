defmodule BlackboxWeb.Layouts do
  @moduledoc """
  Layouts + chrome for Blackbox.

  Ported from skeleton-crew's `Crew.Web.Layouts`, trimmed to the two views
  blackbox ships (Ledger + Vitals). No Tailwind / component library — plain CSS
  classes from `priv/static/assets/css/app.css`.
  """

  use BlackboxWeb, :html

  embed_templates "layouts/*"

  # `app/1` is the Phoenix 1.8 layout function invoked automatically via
  # `layout: {BlackboxWeb.Layouts, :app}`.
  def app(assigns) do
    assigns = assign_new(assigns, :current_page, fn -> nil end)

    ~H"""
    <header class="topbar">
      <div class="brand" style="display: flex; align-items: center; gap: 8px;">
        <div>
          <a href={~p"/"}>blackbox</a>
          <span class="tagline">flight recorder</span>
        </div>
      </div>
      <nav class="nav">
        <.nav_link href={~p"/"} active={@current_page == :efficiency}>Efficiency</.nav_link>
        <.nav_link href={~p"/ledger"} active={@current_page == :ledger}>Ledger</.nav_link>
        <.nav_link href={~p"/vitals"} active={@current_page == :vitals}>Vitals</.nav_link>
      </nav>
    </header>

    <main class="bridge">
      {@inner_content}
    </main>

    <.flash_group flash={@flash} />
    """
  end

  attr :href, :string, required: true
  attr :active, :boolean, default: false
  slot :inner_block, required: true

  defp nav_link(assigns) do
    ~H"""
    <a href={@href} class={["nav-link", @active && "nav-link--active"]}>
      {render_slot(@inner_block)}
    </a>
    """
  end

  attr :flash, :map, required: true
  attr :id, :string, default: "flash-group"

  def flash_group(assigns) do
    ~H"""
    <div id={@id} aria-live="polite">
      <.flash kind={:info} flash={@flash} />
      <.flash kind={:error} flash={@flash} />
    </div>
    """
  end
end
